// BullMQ queue and worker, plus the monitor's timer.
import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";

import { Chain } from "../chain";
import { CLOCK, Clock, describe, within } from "../common";
import { CONFIG, Config } from "../config";
import { Monitor } from "./monitor";
import { Withdrawals } from "./repository";
import { Sender } from "./sender";

/** A PENDING row this old with no nonce gets a new job. */
export const REQUEUE_AFTER_MS = 30_000;
// BullMQ waits for Redis to be ready before a command, so ioredis timeouts alone never fire.
const ENQUEUE_TIMEOUT_MS = 3_000;
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * On close BullMQ removes its connections' listeners although their start-up may still be pending.
 * If that then fails (Redis away, a connect attempt in flight) it emits "error" with nobody
 * listening, which Node treats as uncaught. Keep one listener (BullMQ 5.81.6 internals).
 */
function keepErrorsHandled(owner: object | undefined): void {
  type Emitter = { on(event: string, listener: (err: unknown) => void): unknown; removeAllListeners(event?: string): unknown };
  const { connection, blockingConnection } = (owner ?? {}) as { connection?: Emitter; blockingConnection?: Emitter };
  for (const emitter of [connection, blockingConnection]) {
    if (!emitter) continue;
    const removeAll = emitter.removeAllListeners.bind(emitter);
    emitter.removeAllListeners = (event?: string) => {
      removeAll(...((event === undefined ? [] : [event]) as [string?]));
      emitter.on("error", (err) => console.error("redis after close:", describe(err)));
      return emitter;
    };
  }
}

@Injectable()
export class WithdrawalQueue implements OnApplicationBootstrap, OnModuleDestroy {
  private producer!: Redis;
  private consumer!: Redis;
  private queue!: Queue;
  private worker!: Worker;
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;

  constructor(
    private readonly sender: Sender,
    private readonly monitor: Monitor,
    private readonly withdrawals: Withdrawals,
    private readonly chain: Chain,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onApplicationBootstrap(): void {
    this.producer = new Redis(this.config.redisUrl, { maxRetriesPerRequest: 1, commandTimeout: 3_000 });
    this.consumer = new Redis(this.config.redisUrl, { maxRetriesPerRequest: null });
    for (const connection of [this.producer, this.consumer]) {
      connection.on("error", (err) => console.error("redis queue connection:", describe(err)));
    }
    this.queue = new Queue(this.config.queueName, { connection: this.producer });
    this.worker = new Worker(this.config.queueName, async (job) => this.sender.process(job.data.id), {
      connection: this.consumer,
      concurrency: 10,
    });
    this.worker.on("failed", (job, err) => console.error(`job ${job?.id}:`, describe(err)));
    this.worker.on("error", (err) => console.error("worker:", describe(err)));
    this.queue.on("error", (err) => console.error("queue:", describe(err)));

    if (this.config.monitorIntervalMs > 0) {
      this.timer = setInterval(() => void this.runOnce(), this.config.monitorIntervalMs);
    }
  }

  /** A failure is logged, not thrown: the row is stored and the monitor queues it again. */
  async enqueue(id: string): Promise<boolean> {
    try {
      const added = this.queue.add(
        "send",
        { id },
        // Removed when done, so the same id can be queued again later.
        { jobId: id, attempts: 6, backoff: { type: "exponential", delay: 200 }, removeOnComplete: true, removeOnFail: true },
      );
      await within(added, ENQUEUE_TIMEOUT_MS, "redis enqueue");
      return true;
    } catch (err) {
      console.error(`enqueue ${id}:`, describe(err));
      return false;
    }
  }

  /** One monitor pass; passes never overlap. */
  async runOnce(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        // Confirmations and replacements first: they do not depend on the queue.
        await this.monitor.tick();
        const before = new Date(this.clock.now().getTime() - REQUEUE_AFTER_MS);
        for (const id of await this.withdrawals.unsigned(this.chain.address, before)) {
          if (!(await this.enqueue(id))) break; // Redis is away: try again next pass
        }
      } catch (err) {
        console.error("monitor pass:", describe(err));
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  // Runs before the database and lock connections close. Running work gets a bounded time to finish;
  // work cut off after that is safe because signed bytes are stored before they are broadcast.
  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    keepErrorsHandled(this.worker);
    keepErrorsHandled(this.queue);
    for (const [what, closing] of [
      ["monitor pass", () => this.running],
      // Without Redis a graceful close waits for an event that never comes and leaves BullMQ's
      // timers running, so force it then.
      ["worker close", () => this.worker?.close(this.consumer.status !== "ready")],
      ["queue close", () => this.queue?.close()],
    ] as const) {
      await within(Promise.resolve(closing()), CLOSE_TIMEOUT_MS, what).catch((err) => console.error(describe(err)));
    }
    this.producer?.disconnect();
    this.consumer?.disconnect();
  }
}
