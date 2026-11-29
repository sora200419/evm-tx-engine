// Failure cases found in review: Redis away, fee ceiling, stuck sweeps, stale reads, replacements.
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import { AddressInfo, connect, createServer, Socket } from "node:net";
import request from "supertest";
import { createPublicClient, createTestClient, Hex, http, parseEther, parseGwei } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { AppModule } from "../src/app.module";
import { Chain } from "../src/chain";
import { describe as explain } from "../src/common";
import { loadConfig } from "../src/config";
import { Database } from "../src/database";
import { Monitor } from "../src/withdrawals/monitor";
import { REQUEUE_AFTER_MS, WithdrawalQueue } from "../src/withdrawals/queue";
import { Sender } from "../src/withdrawals/sender";

const env = {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/txengine_test",
  REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:56379",
  RPC_URL: process.env.RPC_URL ?? "http://127.0.0.1:58545",
};
const API_KEY = "test-api-key-0123456789";

const rpc = http(env.RPC_URL);
const node = createPublicClient({ transport: rpc, cacheTime: 0 });
const anvil = createTestClient({ mode: "anvil", transport: rpc });
const randomAddress = () => privateKeyToAccount(generatePrivateKey()).address;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let app: INestApplication;
/** Set once a test has closed the app itself, or a test started none. */
let closed = true;
let wallet: Hex;

async function start(overrides: Record<string, string> = {}) {
  const privateKey = generatePrivateKey();
  wallet = privateKeyToAccount(privateKey).address;
  await anvil.setBalance({ address: wallet, value: parseEther("100") });
  const config = loadConfig({
    ...env,
    HOT_WALLET_PRIVATE_KEY: privateKey,
    API_KEY,
    CONFIRMATIONS: "3",
    STUCK_AFTER_MS: "3600000",
    MONITOR_INTERVAL_MS: "0",
    QUEUE_NAME: `test-${randomUUID()}`,
    ...overrides,
  });
  app = (await Test.createTestingModule({ imports: [AppModule.forConfig(config)] }).compile()).createNestApplication();
  await app.init();
  closed = false;
  await app.get(Database).query("TRUNCATE tx_attempts, withdrawals");
}

const post = (to: string = randomAddress()) =>
  request(app.getHttpServer())
    .post("/withdrawals")
    .set("x-api-key", API_KEY)
    .set("idempotency-key", randomUUID())
    .send({ to, amountWei: "1000" })
    .expect(202);

const get = async (id: string) =>
  (await request(app.getHttpServer()).get(`/withdrawals/${id}`).set("x-api-key", API_KEY).expect(200)).body;

async function until(id: string, done: (w: { status: string; attempts: unknown[] }) => boolean) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const w = await get(id);
    if (done(w)) return w;
    if (Date.now() > deadline) throw new Error(`condition not met, last value: ${JSON.stringify(w)}`);
    await sleep(50);
  }
}
const submitted = (id: string) => until(id, (w) => w.status === "SUBMITTED");
const tick = () => app.get(Monitor).tick();
const mine = (blocks = 1) => anvil.mine({ blocks });
/** Jobs are not run by the queue: the test calls the sender itself. */
const holdQueue = () => jest.spyOn(app.get(WithdrawalQueue), "enqueue").mockResolvedValue(true);

beforeEach(async () => {
  await anvil.setAutomine(true);
  await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("1") });
  await mine();
});

afterEach(async () => {
  jest.restoreAllMocks();
  if (!closed) await app.close();
  closed = true;
  await anvil.setAutomine(true);
});

describe("Redis unreachable", () => {
  it("still answers, still monitors and still shuts down", async () => {
    await start({ REDIS_URL: "redis://127.0.0.1:1" });
    let at = Date.now();
    const { body } = await post();
    expect(Date.now() - at).toBeLessThan(10_000);
    expect(body).toMatchObject({ status: "PENDING", nonce: null });

    await app.get(Database).query("UPDATE withdrawals SET created_at = created_at - $1 * interval '1 millisecond'", [REQUEUE_AFTER_MS]);
    const monitored = jest.spyOn(app.get(Monitor), "tick");
    at = Date.now();
    await app.get(WithdrawalQueue).runOnce();
    expect(monitored).toHaveBeenCalled();
    expect(Date.now() - at).toBeLessThan(10_000);

    at = Date.now();
    closed = true;
    await app.close();
    expect(Date.now() - at).toBeLessThan(20_000);
  });

  it("raises no uncaught error when closed while a connection attempt is in flight", async () => {
    await start({ REDIS_URL: "redis://127.0.0.1:1" });
    jest.spyOn(console, "error").mockImplementation(() => {});
    type Owned = { connection: NodeJS.EventEmitter; blockingConnection: NodeJS.EventEmitter };
    const { consumer, worker, queue } = app.get(WithdrawalQueue) as unknown as {
      consumer: NodeJS.EventEmitter;
      worker: Owned;
      queue: Owned;
    };
    const connections = [worker.connection, worker.blockingConnection, queue.connection];
    await sleep(300);
    await new Promise((resolve) => consumer.once("connecting", resolve));
    closed = true;
    await app.close();
    // Which connection fails late depends on timing, so check each one directly as well.
    expect(connections.map((c) => c.listenerCount("error") > 0)).toEqual([true, true, true]);
    await sleep(1_500); // Jest fails the test on any uncaught error raised meanwhile
  });
});

/** A TCP pass-through to Redis that can be cut, so an outage starts while the app is running. */
async function redisProxy() {
  const target = new URL(env.REDIS_URL);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `redis://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut() {
      if (server.listening) server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

describe("Redis lost while running", () => {
  it("still re-sends a dropped transaction, confirms it and shuts down", async () => {
    await anvil.setAutomine(false);
    const proxy = await redisProxy();
    try {
      await start({ REDIS_URL: proxy.url, STUCK_AFTER_MS: "1000" });
      const to = randomAddress();
      const { body } = await post(to);
      const original = (await submitted(body.id)).attempts[0].txHash as Hex;
      const logged = jest.spyOn(console, "error").mockImplementation(() => {});

      proxy.cut();
      await anvil.dropTransaction({ hash: original });
      await expect(node.getTransaction({ hash: original })).rejects.toThrow();
      await sleep(1100); // old enough to be bumped, which needs the Redis lock
      await tick();
      expect((await node.getTransaction({ hash: original })).hash).toBe(original);

      await mine(3);
      await tick();
      expect((await get(body.id)).status).toBe("CONFIRMED");
      expect(await node.getBalance({ address: to })).toBe(1000n);

      const at = Date.now();
      closed = true;
      await app.close();
      expect(Date.now() - at).toBeLessThan(20_000);
      // Closed by force, not abandoned after the timeout with BullMQ's timers still running.
      expect(logged.mock.calls.flat().join(" ")).not.toContain("worker close timed out");
    } finally {
      proxy.cut();
    }
  });

  it("gives up on a close that never returns", async () => {
    await start();
    const worker = (app.get(WithdrawalQueue) as unknown as { worker: { close(force?: boolean): Promise<void> } }).worker;
    const real = worker.close.bind(worker);
    jest.spyOn(worker, "close").mockReturnValue(new Promise<void>(() => {}));
    jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const at = Date.now();
      closed = true;
      await app.close();
      expect(Date.now() - at).toBeLessThan(10_000);
    } finally {
      jest.restoreAllMocks();
      await real(true);
    }
  }, 20_000);
});

describe("one monitor pass", () => {
  it("monitors before it queues, and stops queueing at the first failure", async () => {
    await start();
    holdQueue();
    await post();
    await post();
    await post();
    await app.get(Database).query("UPDATE withdrawals SET created_at = created_at - $1 * interval '1 millisecond'", [REQUEUE_AFTER_MS]);
    const order: string[] = [];
    jest.spyOn(app.get(Monitor), "tick").mockImplementation(async () => void order.push("monitor"));
    jest.spyOn(app.get(WithdrawalQueue), "enqueue").mockImplementation(async () => {
      order.push("enqueue");
      return false;
    });
    await app.get(WithdrawalQueue).runOnce();
    expect(order).toEqual(["monitor", "enqueue"]);
  });
});

describe("fee ceiling on the first signature", () => {
  it("signs nothing and uses no nonce while the market is above the ceiling", async () => {
    await start({ MAX_FEE_PER_GAS_WEI: "1" });
    holdQueue();
    const { body } = await post();
    await expect(app.get(Sender).process(body.id)).rejects.toThrow("above MAX_FEE_PER_GAS_WEI");
    expect(await get(body.id)).toMatchObject({ status: "PENDING", nonce: null, attempts: [] });
  });

  it("signs a fee exactly at the ceiling", async () => {
    await start({ MAX_FEE_PER_GAS_WEI: parseGwei("10").toString() });
    holdQueue();
    jest.spyOn(app.get(Chain), "estimateFees").mockResolvedValue({ maxFeePerGas: parseGwei("10"), maxPriorityFeePerGas: 1n });
    const { body } = await post();
    await app.get(Sender).process(body.id);
    expect((await get(body.id)).attempts).toHaveLength(1);
  });
});

describe("rows that keep failing", () => {
  it("do not keep a newer lost withdrawal out of the sweep", async () => {
    await start();
    const broken = randomAddress();
    const chain = app.get(Chain);
    const real = chain.estimateGas.bind(chain);
    jest.spyOn(chain, "estimateGas").mockImplementation(async (r) => {
      if (r.to === broken) throw new Error("RPC timeout");
      return real(r);
    });
    jest.spyOn(console, "error").mockImplementation(() => {});
    const db = app.get(Database);
    await db.query(
      `INSERT INTO withdrawals (id, idempotency_key, request_hash, chain_id, from_address, to_address, amount, status, created_at, updated_at)
       SELECT gen_random_uuid(), 'broken-' || n, 'h', 31337, $1, $2, 1, 'PENDING',
              now() - interval '2 hours', now() - interval '2 hours'
         FROM generate_series(1, 100) n`,
      [wallet, broken],
    );
    const queue = app.get(WithdrawalQueue);
    jest.spyOn(queue, "enqueue").mockImplementationOnce(async () => true); // the newer row's job is lost
    const { body } = await post();
    await db.query("UPDATE withdrawals SET created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour' WHERE id = $1", [body.id]);

    const deadline = Date.now() + 30_000;
    while ((await get(body.id)).status !== "SUBMITTED") {
      if (Date.now() > deadline) throw new Error("the newer withdrawal was starved");
      await queue.runOnce();
      await sleep(500);
    }
  });
});

describe("estimate failures", () => {
  it("fails a transfer the recipient would revert, without using a nonce", async () => {
    await start();
    const to = randomAddress();
    await anvil.setCode({ address: to, bytecode: "0x60006000fd" });
    const { body } = await post(to);
    const w = await until(body.id, (x) => x.status === "FAILED");
    expect(w).toMatchObject({ errorCode: "WOULD_REVERT", nonce: null, attempts: [] });
  });
});

describe("stale reads and replacements", () => {
  it("does not flag a mined transaction because the first receipt read was stale", async () => {
    await start();
    const { body } = await post();
    await submitted(body.id);
    await mine(3);
    jest.spyOn(app.get(Chain), "getReceipt").mockResolvedValueOnce(null);
    await tick();
    expect(await get(body.id)).toMatchObject({ status: "CONFIRMED", needsReview: false });
  });

  async function stuck() {
    await anvil.setAutomine(false);
    await start({ STUCK_AFTER_MS: "1500" });
    const to = randomAddress();
    const { body } = await post(to);
    await submitted(body.id);
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("50") });
    await mine(1);
    await sleep(1600);
    return { id: body.id as string, to };
  }

  async function confirmsOnce(id: string, to: Hex) {
    await mine(3);
    await tick();
    const w = await get(id);
    expect(w.status).toBe("CONFIRMED");
    expect(w.attempts.map((a: { status: string }) => a.status)).toEqual(["REPLACED", "CONFIRMED"]);
    expect(await node.getBalance({ address: to })).toBe(1000n);
  }

  it("keeps one replacement when the node's reply to it is lost", async () => {
    const { id, to } = await stuck();
    const chain = app.get(Chain);
    const real = chain.broadcast.bind(chain);
    jest.spyOn(chain, "broadcast").mockImplementationOnce(async (raw) => {
      await real(raw);
      throw new Error("socket hang up");
    });
    await tick();
    expect((await get(id)).attempts[1].status).toBe("SIGNED");
    await confirmsOnce(id, to);
  });

  it("sends the same replacement again when it never reached the node", async () => {
    const { id, to } = await stuck();
    jest.spyOn(app.get(Chain), "broadcast").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    await tick();
    const unsent = (await get(id)).attempts[1];
    expect(unsent.status).toBe("SIGNED");
    await tick(); // too soon to bump again: the stored bytes go out
    expect((await get(id)).attempts[1]).toMatchObject({ txHash: unsent.txHash, status: "SUBMITTED" });
    await confirmsOnce(id, to);
  });

  it("does not sign a replacement the wallet cannot pay", async () => {
    const { id } = await stuck();
    await anvil.setBalance({ address: wallet, value: 1000n });
    await tick();
    expect((await get(id)).attempts).toHaveLength(1);
  });
});

describe("error descriptions", () => {
  it("names the node's reason and removes URLs", () => {
    const err = Object.assign(new Error("Transaction creation failed.\nURL: http://user:secret@host"), {
      details: "max fee per gas less than block base fee at http://user:secret@host/x",
    });
    const text = explain(err);
    expect(text).toContain("max fee per gas less than block base fee");
    expect(text).not.toContain("secret");
  });
});
