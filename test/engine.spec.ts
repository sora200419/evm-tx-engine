// Integration tests against real PostgreSQL, Redis and anvil (`docker compose up -d --wait`).
// Each run uses a fresh random wallet funded on the local chain, so no key is stored anywhere.
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { createPublicClient, createTestClient, Hex, http, parseEther, parseGwei, zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { AppModule } from "../src/app.module";
import { Chain } from "../src/chain";
import { Config, loadConfig } from "../src/config";
import { Database } from "../src/database";
import { WalletLock } from "../src/wallet-lock";
import { Monitor } from "../src/withdrawals/monitor";
import { REQUEUE_AFTER_MS, WithdrawalQueue } from "../src/withdrawals/queue";
import { Withdrawals } from "../src/withdrawals/repository";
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

let app: INestApplication;
let config: Config;
let wallet: Hex;

async function start(overrides: Record<string, string> = {}, funds = parseEther("100"), lock?: Partial<WalletLock>) {
  const privateKey = generatePrivateKey();
  wallet = privateKeyToAccount(privateKey).address;
  await anvil.setBalance({ address: wallet, value: funds });
  config = loadConfig({
    ...env,
    HOT_WALLET_PRIVATE_KEY: privateKey,
    API_KEY,
    CONFIRMATIONS: "3",
    STUCK_AFTER_MS: "3600000",
    MONITOR_INTERVAL_MS: "0",
    QUEUE_NAME: `test-${randomUUID()}`,
    ...overrides,
  });
  let builder = Test.createTestingModule({ imports: [AppModule.forConfig(config)] });
  if (lock) builder = builder.overrideProvider(WalletLock).useValue(lock);
  app = (await builder.compile()).createNestApplication();
  await app.init();
  await app.get(Database).query("TRUNCATE tx_attempts, withdrawals");
}

const post = (body: object, key: string = randomUUID()) =>
  request(app.getHttpServer()).post("/withdrawals").set("x-api-key", API_KEY).set("idempotency-key", key).send(body);

const get = async (id: string) =>
  (await request(app.getHttpServer()).get(`/withdrawals/${id}`).set("x-api-key", API_KEY).expect(200)).body;

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met, last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const signed = (id: string) => until(() => get(id), (w) => w.attempts.length > 0 || w.status === "FAILED");
const submitted = (id: string) => until(() => get(id), (w) => w.status === "SUBMITTED" || w.status === "FAILED");
const tick = () => app.get(Monitor).tick();
const mine = (blocks = 1) => anvil.mine({ blocks });

beforeEach(async () => {
  await anvil.setAutomine(true);
  await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("1") });
  await mine();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await app?.close();
  await anvil.setAutomine(true);
});

describe("POST /withdrawals", () => {
  it("rejects a missing key, bad input and amounts over the limit", async () => {
    await start();
    const good = { to: randomAddress(), amountWei: "1" };
    await request(app.getHttpServer()).post("/withdrawals").send(good).expect(401);
    await request(app.getHttpServer()).post("/withdrawals").set("x-api-key", "wrong-key-0123456789").send(good).expect(401);
    await request(app.getHttpServer()).post("/withdrawals").set("x-api-key", API_KEY).send(good).expect(400);
    for (const amountWei of ["0", "-1", "1.5", "1,000", "1e18", 5]) {
      await post({ to: good.to, amountWei }).expect(400);
    }
    await post({ to: "0x1234", amountWei: "1" }).expect(400);
    await post({ to: zeroAddress, amountWei: "1" }).expect(400);
    await post({ ...good, nonce: 5 }).expect(400);
    const over = await post({ to: good.to, amountWei: (config.maxWithdrawalWei + 1n).toString() }).expect(422);
    expect(over.body.error.code).toBe("AMOUNT_OVER_LIMIT");
    expect(await app.get(Database).query("SELECT 1 FROM withdrawals")).toHaveLength(0);
  });

  it("creates one transfer for one idempotency key, even when 20 requests race", async () => {
    await start();
    const body = { to: randomAddress(), amountWei: "1000" };
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 20 }, () => post(body, key)));
    expect(responses.map((r) => r.status).sort()).toEqual([...Array(19).fill(200), 202]);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);

    await submitted(responses[0].body.id);
    expect(await node.getTransactionCount({ address: wallet })).toBe(1);
    expect(await node.getBalance({ address: body.to })).toBe(1000n);

    await post(body, key).expect(200);
    const reused = await post({ ...body, amountWei: "2000" }, key).expect(409);
    expect(reused.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });
});

describe("nonce allocation", () => {
  async function sendFifty() {
    const to = randomAddress();
    const responses = await Promise.all(Array.from({ length: 50 }, () => post({ to, amountWei: "1000" })));
    expect(responses.every((r) => r.status === 202)).toBe(true);
    const all = await Promise.all(responses.map((r) => signed(r.body.id)));
    expect(all.map((w) => w.nonce).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    await until(
      async () => {
        await tick(); // sends again anything the node did not accept
        return node.getTransactionCount({ address: wallet });
      },
      (count) => count === 50,
    );
    await mine(3);
    await tick();
    const final = await Promise.all(responses.map((r) => get(r.body.id)));
    expect(final.map((w) => w.status)).toEqual(Array(50).fill("CONFIRMED"));
    expect(await node.getBalance({ address: to })).toBe(50_000n);
  }

  it("gives 50 concurrent withdrawals the nonces 0 to 49 and confirms them all", async () => {
    await start();
    await sendFifty();
  });

  it("never shares a nonce even if the Redis lock does nothing", async () => {
    await start({}, parseEther("100"), { withLock: <T>(_key: string, work: () => Promise<T>) => work() });
    // The unique constraint rejects the collisions; the queue retries them and the sweep picks up the rest.
    const withdrawals = app.get(Withdrawals);
    const sweep = setInterval(() => {
      void withdrawals.unsigned(wallet, new Date()).then((ids) => Promise.all(ids.map((id) => app.get(WithdrawalQueue).enqueue(id))));
    }, 500);
    try {
      await sendFifty();
    } finally {
      clearInterval(sweep);
    }
  });

  it("fails a transfer the wallet cannot pay without using up a nonce", async () => {
    await start({ MAX_WITHDRAWAL_WEI: parseEther("10").toString() }, parseEther("1"));
    const tooBig = await post({ to: randomAddress(), amountWei: parseEther("2").toString() }).expect(202);
    const failed = await signed(tooBig.body.id);
    expect(failed).toMatchObject({ status: "FAILED", errorCode: "INSUFFICIENT_FUNDS", nonce: null });
    const next = await post({ to: randomAddress(), amountWei: "1" }).expect(202);
    expect((await submitted(next.body.id)).nonce).toBe(0);
  });

  it("counts signed transfers the node has not seen against the balance", async () => {
    await start({ MAX_WITHDRAWAL_WEI: parseEther("10").toString() }, parseEther("1"));
    // The node never gets the first one, so its own gas estimate cannot know about it.
    jest.spyOn(app.get(Chain), "broadcast").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const amountWei = parseEther("0.6").toString();
    const first = await post({ to: randomAddress(), amountWei }).expect(202);
    expect((await signed(first.body.id)).nonce).toBe(0);
    const second = await post({ to: randomAddress(), amountWei }).expect(202);
    expect(await signed(second.body.id)).toMatchObject({ status: "FAILED", errorCode: "INSUFFICIENT_FUNDS", nonce: null });
  });
});

describe("repeated work and startup", () => {
  it("signs once when the same job runs several times at once", async () => {
    await start();
    const queue = app.get(WithdrawalQueue);
    jest.spyOn(queue, "enqueue").mockImplementation(async () => true);
    const { body } = await post({ to: randomAddress(), amountWei: "1000" }).expect(202);
    // A lock that does nothing would hide nothing here: the runs overlap before the lock is taken.
    await Promise.all(Array.from({ length: 5 }, () => app.get(Sender).process(body.id)));
    const w = await get(body.id);
    expect(w).toMatchObject({ status: "SUBMITTED", nonce: 0 });
    expect(w.attempts).toHaveLength(1);
  });

  it("never signs a withdrawal accepted under another hot wallet", async () => {
    await start();
    const queue = app.get(WithdrawalQueue);
    jest.spyOn(queue, "enqueue").mockImplementation(async () => true);
    const { body } = await post({ to: randomAddress(), amountWei: "1000" }).expect(202);
    await app.get(Database).query("UPDATE withdrawals SET from_address = $1", [randomAddress()]);
    await app.get(Sender).process(body.id);
    expect(await get(body.id)).toMatchObject({ status: "PENDING", nonce: null, attempts: [] });
  });

  it("checks the other transactions when one check fails", async () => {
    await start();
    const first = await post({ to: randomAddress(), amountWei: "1" }).expect(202);
    const head = await submitted(first.body.id);
    const second = await post({ to: randomAddress(), amountWei: "1" }).expect(202);
    await submitted(second.body.id);
    await mine(3);
    const chain = app.get(Chain);
    const real = chain.getReceipt.bind(chain);
    jest.spyOn(chain, "getReceipt").mockImplementation(async (hash) => {
      if (hash === head.attempts[0].txHash) throw new Error("RPC timeout");
      return real(hash);
    });
    await tick();
    expect((await get(first.body.id)).status).toBe("SUBMITTED");
    expect((await get(second.body.id)).status).toBe("CONFIRMED");
  });

  it("refuses to start on any chain but the local test chain", async () => {
    await anvil.request({ method: "anvil_setChainId" as never, params: [1] as never });
    try {
      await expect(start()).rejects.toThrow("Refusing to start");
    } finally {
      await anvil.request({ method: "anvil_setChainId" as never, params: [31337] as never });
    }
  });
});

describe("confirmation and failures", () => {
  async function one(amountWei = "1000") {
    const to = randomAddress();
    const response = await post({ to, amountWei }).expect(202);
    return { id: response.body.id as string, to };
  }

  it("waits for the required confirmations", async () => {
    await start();
    const { id } = await one();
    await submitted(id);
    await mine(1); // 2 confirmations of 3
    await tick();
    expect((await get(id)).status).toBe("SUBMITTED");
    await mine(1);
    await tick();
    expect((await get(id)).status).toBe("CONFIRMED");
  });

  it("marks a transfer that reverts on-chain as FAILED", async () => {
    await anvil.setAutomine(false);
    await start();
    const { id, to } = await one();
    await submitted(id);
    // Code that always reverts appears at the recipient after signing, before mining.
    await anvil.setCode({ address: to, bytecode: "0x60006000fd" });
    await mine(3);
    await tick();
    const w = await get(id);
    expect(w).toMatchObject({ status: "FAILED", errorCode: "REVERTED_ON_CHAIN" });
    expect(w.attempts.map((a: { status: string }) => a.status)).toEqual(["FAILED"]);
  });

  it("keeps the same transaction when the node's reply is lost", async () => {
    await start();
    const chain = app.get(Chain);
    const real = chain.broadcast.bind(chain);
    jest.spyOn(chain, "broadcast").mockImplementationOnce(async (raw) => {
      await real(raw);
      throw new Error("socket hang up");
    });
    const { id, to } = await one();
    expect((await signed(id)).status).toBe("PENDING");
    await mine(3);
    await tick();
    const w = await get(id);
    expect(w.status).toBe("CONFIRMED");
    expect(w.attempts).toHaveLength(1);
    expect(await node.getBalance({ address: to })).toBe(1000n);
  });

  it("sends the stored bytes again when the node never received them", async () => {
    await start();
    jest.spyOn(app.get(Chain), "broadcast").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const { id, to } = await one();
    const before = await signed(id);
    expect(before.status).toBe("PENDING");
    expect(await node.getTransactionCount({ address: wallet })).toBe(0);
    await tick();
    await mine(3);
    await tick();
    const after = await get(id);
    expect(after.status).toBe("CONFIRMED");
    expect(after.attempts.map((a: { txHash: string }) => a.txHash)).toEqual([before.attempts[0].txHash]);
    expect(await node.getBalance({ address: to })).toBe(1000n);
  });

  it("flags a nonce used by a transaction it does not know instead of guessing", async () => {
    await start();
    jest.spyOn(app.get(Chain), "broadcast").mockRejectedValue(new Error("offline"));
    const { id } = await one();
    await signed(id);
    await anvil.setNonce({ address: wallet, nonce: 1 });
    await tick();
    expect(await get(id)).toMatchObject({ status: "PENDING", needsReview: true });
  });

  it("does not let a job that always fails block the ones behind it", async () => {
    await start();
    const chain = app.get(Chain);
    const real = chain.estimateGas.bind(chain);
    const broken = randomAddress();
    jest.spyOn(chain, "estimateGas").mockImplementation(async (r) => {
      if (r.to === broken) throw new Error("RPC timeout");
      return real(r);
    });
    const head = await post({ to: broken, amountWei: "1" }).expect(202);
    const behind = await one();
    expect((await submitted(behind.id)).status).toBe("SUBMITTED");
    expect(await get(head.body.id)).toMatchObject({ status: "PENDING", nonce: null });
  });

  it("queues a stored withdrawal again when its job was lost", async () => {
    await start();
    const queue = app.get(WithdrawalQueue);
    jest.spyOn(queue, "enqueue").mockImplementationOnce(async () => true);
    const { id } = await one();
    await queue.runOnce(); // too recent to be requeued
    expect((await get(id)).nonce).toBeNull();
    await app.get(Database).query("UPDATE withdrawals SET created_at = created_at - $1 * interval '1 millisecond'", [REQUEUE_AFTER_MS]);
    await queue.runOnce();
    expect((await submitted(id)).status).toBe("SUBMITTED");
  });
});

describe("stuck transactions", () => {
  it("replaces a transaction the base fee left behind, and only one of them pays", async () => {
    await anvil.setAutomine(false);
    await start({ STUCK_AFTER_MS: "0" });
    const to = randomAddress();
    const { body } = await post({ to, amountWei: "1000" }).expect(202);
    const original = await submitted(body.id);
    // The base fee jumps above what the transaction offers, so blocks leave it out.
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("50") });
    await mine(1);
    expect(await node.getTransactionCount({ address: wallet })).toBe(0);

    await tick();
    const bumped = await get(body.id);
    expect(bumped.attempts).toHaveLength(2);
    const [first, second] = bumped.attempts;
    expect(BigInt(second.maxFeePerGas) * 10n).toBeGreaterThanOrEqual(BigInt(first.maxFeePerGas) * 11n);
    expect(BigInt(second.maxPriorityFeePerGas) * 10n).toBeGreaterThanOrEqual(BigInt(first.maxPriorityFeePerGas) * 11n);
    expect(second.status).toBe("SUBMITTED");
    expect(bumped.nonce).toBe(original.nonce);

    await mine(3);
    await tick();
    const final = await get(body.id);
    expect(final.status).toBe("CONFIRMED");
    expect(final.attempts.map((a: { status: string }) => a.status)).toEqual(["REPLACED", "CONFIRMED"]);
    expect(await node.getBalance({ address: to })).toBe(1000n);
  });

  it("adds one replacement when two monitor passes run at once", async () => {
    await anvil.setAutomine(false);
    await start({ STUCK_AFTER_MS: "1500" });
    const { body } = await post({ to: randomAddress(), amountWei: "1000" }).expect(202);
    await submitted(body.id);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await Promise.all([tick(), tick()]);
    expect((await get(body.id)).attempts).toHaveLength(2);
  });

  it("does not raise fees past the ceiling", async () => {
    await anvil.setAutomine(false);
    await start({ STUCK_AFTER_MS: "0", MAX_FEE_PER_GAS_WEI: parseGwei("10").toString() });
    const { body } = await post({ to: randomAddress(), amountWei: "1000" }).expect(202);
    await submitted(body.id);
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("50") });
    await mine(1);
    await tick();
    expect((await get(body.id)).attempts).toHaveLength(1);
  });
});
