// A Redis lock per hot wallet. It keeps nonce allocation orderly; it is not the safety guarantee
// (a lock can expire under a slow holder). The unique (chain, wallet, nonce) constraint is.
import { Inject, Injectable, OnApplicationShutdown } from "@nestjs/common";
import Redis from "ioredis";
import { randomUUID } from "node:crypto";

import { describe } from "./common";
import { CONFIG, Config } from "./config";

const TTL_MS = 15_000;
const WAIT_MS = 30_000;
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

@Injectable()
export class WalletLock implements OnApplicationShutdown {
  private readonly redis: Redis;

  constructor(@Inject(CONFIG) config: Config) {
    this.redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, connectTimeout: 5_000, commandTimeout: 5_000 });
    this.redis.on("error", (err) => console.error("redis lock connection:", describe(err)));
  }

  async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const name = `lock:${key}`;
    const token = randomUUID();
    const deadline = Date.now() + WAIT_MS;
    while ((await this.redis.set(name, token, "PX", TTL_MS, "NX")) !== "OK") {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${name}`);
      await sleep(5 + Math.random() * 20);
    }
    try {
      return await work();
    } finally {
      // A failed release must not hide the result; the lock expires by itself.
      await this.redis.eval(RELEASE, 1, name, token).catch((err) => console.error("redis unlock:", describe(err)));
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}
