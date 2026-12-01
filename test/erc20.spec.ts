// ERC-20 withdrawals against test tokens that misbehave the way real ones do (contracts/TestTokens.sol).
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeEventTopics, erc20Abi, getAddress, Hex, http, Log, parseAbi, parseEther, parseGwei } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

import { AppModule } from "../src/app.module";
import { Chain } from "../src/chain";
import { CONFIG, Config, loadConfig } from "../src/config";
import { Database } from "../src/database";
import { Monitor } from "../src/withdrawals/monitor";
import { WithdrawalQueue } from "../src/withdrawals/queue";
import { Sender } from "../src/withdrawals/sender";
import { movedTokens } from "../src/withdrawals/transfers";
import tokens from "./fixtures/tokens.json";

const env = {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/txengine_test",
  REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:56379",
  RPC_URL: process.env.RPC_URL ?? "http://127.0.0.1:58545",
};
const API_KEY = "test-api-key-0123456789";
const LIMIT = 1_000_000n;
const mintAbi = parseAbi(["function mint(address to, uint256 value)"]);

const rpc = http(env.RPC_URL);
const node = createPublicClient({ transport: rpc, cacheTime: 0 });
const anvil = createTestClient({ mode: "anvil", transport: rpc });
const deployer = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: foundry, transport: rpc });
const randomAddress = () => privateKeyToAccount(generatePrivateKey()).address;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Kind = keyof typeof tokens;
const deployed = {} as Record<Kind, Hex>;
/** Allowlisted like the tokens, but there is no contract there. */
const noCode = randomAddress();

const mined = (hash: Hex) => node.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 50 });

beforeAll(async () => {
  await anvil.setAutomine(true);
  await anvil.setBalance({ address: deployer.account.address, value: parseEther("100") });
  for (const kind of Object.keys(tokens) as Kind[]) {
    const { abi, bytecode } = tokens[kind];
    const hash = await deployer.deployContract({ abi, bytecode: bytecode as Hex });
    deployed[kind] = getAddress((await mined(hash)).contractAddress!);
  }
});

let app: INestApplication;
let wallet: Hex;

/** Call while automine is on. */
async function mint(kind: Kind, value: bigint) {
  await mined(await deployer.writeContract({ address: deployed[kind], abi: mintAbi, functionName: "mint", args: [wallet, value] }));
}

const balanceOf = (token: Hex, owner: Hex) => node.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });

async function start(overrides: Record<string, string> = {}, eth = parseEther("10")) {
  const privateKey = generatePrivateKey();
  wallet = privateKeyToAccount(privateKey).address;
  await anvil.setBalance({ address: wallet, value: eth });
  const config = loadConfig({
    ...env,
    HOT_WALLET_PRIVATE_KEY: privateKey,
    API_KEY,
    CONFIRMATIONS: "3",
    STUCK_AFTER_MS: "3600000",
    MONITOR_INTERVAL_MS: "0",
    INDEXER_INTERVAL_MS: "0",
    QUEUE_NAME: `test-${randomUUID()}`,
    MAX_WITHDRAWAL_WEI: "1000",
    TOKEN_LIMITS: [...Object.values(deployed), noCode].map((address) => `${address}:${LIMIT}`).join(","),
    ...overrides,
  });
  app = (await Test.createTestingModule({ imports: [AppModule.forConfig(config)] }).compile()).createNestApplication();
  await app.init();
  await app.get(Database).query("TRUNCATE tx_attempts, withdrawals");
}

const post = (body: object, key: string = randomUUID()) =>
  request(app.getHttpServer()).post("/withdrawals").set("x-api-key", API_KEY).set("idempotency-key", key).send(body);

const tokenBody = (kind: Kind, amount = 1000n) => ({ to: randomAddress(), token: deployed[kind], amount: amount.toString() });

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
const submitted = (id: string) => until(id, (w) => w.status === "SUBMITTED" || w.status === "FAILED");
const signed = (id: string) => until(id, (w) => w.attempts.length > 0 || w.status === "FAILED");
const tick = () => app.get(Monitor).tick();
const mine = (blocks = 1) => anvil.mine({ blocks });

async function confirm(id: string) {
  await mine(3);
  await tick();
  return get(id);
}

beforeEach(async () => {
  await anvil.setAutomine(true);
  await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("1") });
  await mine();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await app?.close();
  app = undefined as unknown as INestApplication;
  await anvil.setAutomine(true);
});

describe("POST /withdrawals with a token", () => {
  it("applies the allowlist and the token's own limit", async () => {
    await start();
    const good = tokenBody("StandardToken");
    const other = await post({ ...good, token: randomAddress() }).expect(422);
    expect(other.body.error.code).toBe("TOKEN_NOT_ALLOWED");
    const over = await post({ ...good, amount: (LIMIT + 1n).toString() }).expect(422);
    expect(over.body.error.code).toBe("AMOUNT_OVER_LIMIT");
    await post({ ...good, to: good.token }).expect(400);
    await post({ ...good, amountWei: "1" }).expect(400);
    await post({ to: good.to, token: good.token, amountWei: "1" }).expect(400);
    await post({ to: good.to, amount: "1" }).expect(400);
    for (const amount of ["0", "1.5", "1,000", 5]) await post({ ...good, amount }).expect(400);
    expect(await app.get(Database).query("SELECT 1 FROM withdrawals")).toHaveLength(0);
    // The ETH limit (1000 wei here) does not apply to tokens, and the token limit is inclusive.
    await post({ ...good, amount: LIMIT.toString() }).expect(202);
    await post({ to: good.to, amountWei: "1001" }).expect(422);
  });

  it("is off when no token is configured", async () => {
    await start({ TOKEN_LIMITS: "" });
    expect((await post(tokenBody("StandardToken")).expect(422)).body.error.code).toBe("TOKEN_NOT_ALLOWED");
  });

  it("refuses a limit written with a separator", () => {
    const base = { ...env, HOT_WALLET_PRIVATE_KEY: generatePrivateKey(), API_KEY };
    expect(() => loadConfig({ ...base, TOKEN_LIMITS: `${noCode}:1,000` })).toThrow("TOKEN_LIMITS");
    expect(() => loadConfig({ ...base, TOKEN_LIMITS: `${noCode}:1.5` })).toThrow("TOKEN_LIMITS");
    // One letter's case flipped: the checksum no longer matches, as with a mistyped address.
    const mistyped = getAddress(deployed.StandardToken).replace(/[a-f](?=[^a-f]*$)/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    expect(() => loadConfig({ ...base, TOKEN_LIMITS: `${mistyped}:1` })).toThrow("TOKEN_LIMITS");
  });

  it("treats the same key with another token as a different request", async () => {
    await start();
    await mint("StandardToken", 5000n);
    const body = tokenBody("StandardToken");
    const key = randomUUID();
    await post(body, key).expect(202);
    await post(body, key).expect(200);
    await post({ ...body, token: deployed.NoReturnToken }, key).expect(409);
    await post({ to: body.to, amountWei: "1000" }, key).expect(409);
  });
});

describe("movedTokens", () => {
  const [token, from, to, other] = [randomAddress(), randomAddress(), randomAddress(), randomAddress()];
  const log = (over: { address?: Hex; from?: Hex; to?: Hex; value?: bigint } = {}) => {
    const l = { address: token, from, to, value: 5n, ...over };
    return {
      address: l.address,
      topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: l.from, to: l.to } }),
      data: encodeAbiParameters([{ type: "uint256" }], [l.value]),
    } as unknown as Log;
  };

  it("accepts only the exact movement", () => {
    expect(movedTokens([log()], token, from, to, 5n)).toBe(true);
    for (const wrong of [{ address: other }, { from: other }, { to: other }, { value: 4n }]) {
      expect(movedTokens([log(wrong)], token, from, to, 5n)).toBe(false);
    }
    expect(movedTokens([], token, from, to, 5n)).toBe(false);
  });
});

describe("token transfers", () => {
  it.each(["StandardToken", "NoReturnToken"] as const)("moves %s units and no ETH", async (kind) => {
    await start();
    await mint(kind, 5000n);
    const body = tokenBody(kind);
    const { body: created } = await post(body).expect(202);
    expect(await submitted(created.id)).toMatchObject({ status: "SUBMITTED", token: body.token, amount: "1000" });
    expect(await confirm(created.id)).toMatchObject({ status: "CONFIRMED", needsReview: false });
    expect(await balanceOf(body.token, body.to)).toBe(1000n);
    expect(await balanceOf(body.token, wallet)).toBe(4000n);
    expect(await node.getBalance({ address: body.to })).toBe(0n);
  });

  it("does not send a transfer the token answers false to", async () => {
    await start();
    await mint("FalseToken", 5000n);
    const { body } = await post(tokenBody("FalseToken")).expect(202);
    expect(await signed(body.id)).toMatchObject({ status: "FAILED", errorCode: "TRANSFER_REFUSED", nonce: null });
    expect(await node.getTransactionCount({ address: wallet })).toBe(0);
  });

  it("does not send to an allowlisted address that has no code", async () => {
    await start();
    const { body } = await post({ to: randomAddress(), token: noCode, amount: "1" }).expect(202);
    expect(await signed(body.id)).toMatchObject({ status: "FAILED", errorCode: "NOT_A_TOKEN", nonce: null });
  });

  it("fails a transfer larger than the token balance without using a nonce", async () => {
    await start();
    await mint("StandardToken", 10n);
    const { body } = await post(tokenBody("StandardToken")).expect(202);
    expect(await signed(body.id)).toMatchObject({ status: "FAILED", errorCode: "WOULD_REVERT", nonce: null });
  });

  it("counts signed token transfers the node has not seen against the token balance", async () => {
    await start();
    await mint("StandardToken", 1500n);
    jest.spyOn(app.get(Chain), "broadcast").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const first = await post(tokenBody("StandardToken")).expect(202);
    expect((await signed(first.body.id)).attempts).toHaveLength(1);
    const second = await post(tokenBody("StandardToken")).expect(202);
    expect(await signed(second.body.id)).toMatchObject({ status: "FAILED", errorCode: "INSUFFICIENT_TOKEN_BALANCE", nonce: null });
  });

  it("does not count token units as ETH when checking an ETH withdrawal", async () => {
    // Enough ETH for gas, far less than the token amount read as wei.
    await start(
      { TOKEN_LIMITS: `${deployed.StandardToken}:${parseEther("5")}`, MAX_WITHDRAWAL_WEI: parseEther("1").toString() },
      parseEther("0.01"),
    );
    await mint("StandardToken", parseEther("5"));
    jest.spyOn(app.get(Chain), "broadcast").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const token = await post(tokenBody("StandardToken", parseEther("5"))).expect(202);
    expect(await signed(token.body.id)).toMatchObject({ nonce: 0 });
    const ether = await post({ to: randomAddress(), amountWei: "1000" }).expect(202);
    expect(await signed(ether.body.id)).toMatchObject({ nonce: 1 });
  });

  it("checks the token limit again when signing", async () => {
    await start();
    jest.spyOn(app.get(WithdrawalQueue), "enqueue").mockResolvedValue(true);
    await mint("StandardToken", LIMIT * 2n);
    const { body } = await post(tokenBody("StandardToken")).expect(202);
    await app.get(Database).query("UPDATE withdrawals SET amount = $1", [(LIMIT + 1n).toString()]);
    await app.get(Sender).process(body.id);
    expect(await get(body.id)).toMatchObject({ status: "FAILED", errorCode: "AMOUNT_OVER_LIMIT", nonce: null });
  });

  it("checks the ETH limit and the allowlist again when signing", async () => {
    await start();
    jest.spyOn(app.get(WithdrawalQueue), "enqueue").mockResolvedValue(true);
    const ether = await post({ to: randomAddress(), amountWei: "1000" }).expect(202);
    const token = await post(tokenBody("StandardToken")).expect(202);
    const config = app.get<Config>(CONFIG);
    config.maxWithdrawalWei = 1n;
    config.tokenLimits.clear();
    await app.get(Sender).process(ether.body.id);
    await app.get(Sender).process(token.body.id);
    expect(await get(ether.body.id)).toMatchObject({ status: "FAILED", errorCode: "AMOUNT_OVER_LIMIT", nonce: null });
    expect(await get(token.body.id)).toMatchObject({ status: "FAILED", errorCode: "TOKEN_NOT_ALLOWED", nonce: null });
  });

  it("returns the accepted withdrawal on a repeat, even after the token was removed", async () => {
    await start();
    jest.spyOn(app.get(WithdrawalQueue), "enqueue").mockResolvedValue(true);
    const body = tokenBody("StandardToken");
    const key = randomUUID();
    const first = await post(body, key).expect(202);
    app.get<Config>(CONFIG).tokenLimits.clear();
    expect((await post(body, key).expect(200)).body.id).toBe(first.body.id);
    await post({ ...body, amount: "2" }, key).expect(409);
    await post(body).expect(422);
  });

  it("refuses a token listed twice, also in another letter case", () => {
    const base = { ...env, HOT_WALLET_PRIVATE_KEY: generatePrivateKey(), API_KEY };
    const token = deployed.StandardToken;
    expect(() => loadConfig({ ...base, TOKEN_LIMITS: `${token}:100,${token.toLowerCase()}:999999` })).toThrow("twice");
  });

  it("sends enough gas for a recipient whose balance is emptied before mining", async () => {
    await start();
    await mint("StandardToken", 5000n);
    const recipient = privateKeyToAccount(generatePrivateKey());
    await anvil.setBalance({ address: recipient.address, value: parseEther("1") });
    const token = deployed.StandardToken;
    await mined(await deployer.writeContract({ address: token, abi: mintAbi, functionName: "mint", args: [recipient.address, 1n] }));

    await anvil.setAutomine(false);
    const { body } = await post({ to: recipient.address, token, amount: "1000" }).expect(202);
    const ours = (await submitted(body.id)).attempts[0] as { txHash: Hex };
    // A higher tip puts the recipient's own transfer first in the block.
    const theirs = await createWalletClient({ account: recipient, chain: foundry, transport: rpc }).writeContract({
      address: token,
      abi: erc20Abi,
      functionName: "transfer",
      args: [randomAddress(), 1n],
      maxFeePerGas: parseGwei("200"),
      maxPriorityFeePerGas: parseGwei("100"),
    });
    expect(await confirm(body.id)).toMatchObject({ status: "CONFIRMED" });
    expect(await balanceOf(token, recipient.address)).toBe(1000n);
    // Without this order the slot would never have been emptied and the test would prove nothing.
    const [first, second] = await Promise.all([mined(theirs), mined(ours.txHash)]);
    expect(first.blockNumber).toBe(second.blockNumber);
    expect(first.transactionIndex).toBeLessThan(second.transactionIndex);
  });

  it("marks a token transfer that reverts on-chain as FAILED, not for review", async () => {
    await start();
    const { abi, bytecode } = tokens.StandardToken;
    const own = getAddress((await mined(await deployer.deployContract({ abi, bytecode: bytecode as Hex }))).contractAddress!);
    app.get<Config>(CONFIG).tokenLimits.set(own, LIMIT);
    await mined(await deployer.writeContract({ address: own, abi: mintAbi, functionName: "mint", args: [wallet, 5000n] }));
    await anvil.setAutomine(false);
    const { body } = await post({ to: randomAddress(), token: own, amount: "1000" }).expect(202);
    await submitted(body.id);
    await anvil.setCode({ address: own, bytecode: "0x60006000fd" });
    expect(await confirm(body.id)).toMatchObject({ status: "FAILED", errorCode: "REVERTED_ON_CHAIN", needsReview: false });
  });

  it("does not count one token's pending transfers against another", async () => {
    await start();
    await mint("StandardToken", 1000n);
    await mint("NoReturnToken", 1000n);
    jest.spyOn(app.get(Chain), "broadcast").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const first = await post(tokenBody("StandardToken")).expect(202);
    expect(await signed(first.body.id)).toMatchObject({ nonce: 0 });
    const second = await post(tokenBody("NoReturnToken")).expect(202);
    expect(await signed(second.body.id)).toMatchObject({ nonce: 1 });
  });

  it("never signs more concurrent transfers than the token balance covers", async () => {
    await start();
    await mint("StandardToken", 5000n);
    await anvil.setAutomine(false);
    const responses = await Promise.all(Array.from({ length: 10 }, () => post(tokenBody("StandardToken")).expect(202)));
    const all = await Promise.all(responses.map((r) => signed(r.body.id)));
    expect(all.filter((w) => w.status !== "FAILED")).toHaveLength(5);
  });

  it("moves the tokens once when the node's reply is lost", async () => {
    await start();
    await mint("StandardToken", 5000n);
    const chain = app.get(Chain);
    const real = chain.broadcast.bind(chain);
    jest.spyOn(chain, "broadcast").mockImplementationOnce(async (raw) => {
      await real(raw);
      throw new Error("socket hang up");
    });
    const body = tokenBody("StandardToken");
    const { body: created } = await post(body).expect(202);
    expect((await signed(created.id)).status).toBe("PENDING");
    const final = await confirm(created.id);
    expect(final.status).toBe("CONFIRMED");
    expect(final.attempts).toHaveLength(1);
    expect(await balanceOf(body.token, body.to)).toBe(1000n);
    expect(await balanceOf(body.token, wallet)).toBe(4000n);
  });

  it("shows a mined transfer as submitted when it needs review after a lost reply", async () => {
    await start();
    await mint("FeeToken", 5000n);
    jest.spyOn(console, "error").mockImplementation(() => {});
    const chain = app.get(Chain);
    const real = chain.broadcast.bind(chain);
    jest.spyOn(chain, "broadcast").mockImplementationOnce(async (raw) => {
      await real(raw);
      throw new Error("socket hang up");
    });
    const { body } = await post(tokenBody("FeeToken")).expect(202);
    await signed(body.id);
    const final = await confirm(body.id);
    expect(final).toMatchObject({ status: "SUBMITTED", needsReview: true });
    expect(final.attempts[0].status).toBe("SUBMITTED");
  });

  it("bumps a token transfer whose amount exceeds the wallet's wei", async () => {
    const amount = parseEther("5");
    await start({ STUCK_AFTER_MS: "0", TOKEN_LIMITS: `${deployed.StandardToken}:${amount}` }, parseEther("0.05"));
    await mint("StandardToken", amount);
    await anvil.setAutomine(false);
    const { body } = await post(tokenBody("StandardToken", amount)).expect(202);
    await submitted(body.id);
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("50") });
    await mine(1);
    await tick();
    expect((await get(body.id)).attempts).toHaveLength(2);
  });

  it("asks for review instead of confirming when the token moved a different amount", async () => {
    await start();
    await mint("FeeToken", 5000n);
    jest.spyOn(console, "error").mockImplementation(() => {});
    const body = tokenBody("FeeToken");
    const { body: created } = await post(body).expect(202);
    await submitted(created.id);
    expect(await confirm(created.id)).toMatchObject({ status: "SUBMITTED", needsReview: true });
    expect(await balanceOf(body.token, body.to)).toBe(990n);
  });

  it("replaces a stuck token transfer with the same token transfer", async () => {
    await start({ STUCK_AFTER_MS: "0" });
    await mint("StandardToken", 5000n);
    await anvil.setAutomine(false);
    const body = tokenBody("StandardToken");
    const { body: created } = await post(body).expect(202);
    await submitted(created.id);
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: parseGwei("50") });
    await mine(1);
    await tick();
    expect((await get(created.id)).attempts).toHaveLength(2);
    const final = await confirm(created.id);
    expect(final.status).toBe("CONFIRMED");
    expect(final.attempts.map((a: { status: string }) => a.status)).toEqual(["REPLACED", "CONFIRMED"]);
    expect(await balanceOf(body.token, body.to)).toBe(1000n);
    expect(await node.getBalance({ address: body.token })).toBe(0n);
  });

  it("gives mixed ETH and token withdrawals one run of nonces", async () => {
    await start();
    await mint("StandardToken", 100_000n);
    const bodies = Array.from({ length: 20 }, (_, i) => (i % 2 ? tokenBody("StandardToken") : { to: randomAddress(), amountWei: "1000" }));
    const responses = await Promise.all(bodies.map((body) => post(body).expect(202)));
    const all = (await Promise.all(responses.map((r) => signed(r.body.id)))) as unknown as { nonce: number }[];
    expect(all.map((w) => w.nonce).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    const deadline = Date.now() + 30_000;
    while ((await node.getTransactionCount({ address: wallet })) < 20) {
      if (Date.now() > deadline) throw new Error("not all transactions were mined");
      await tick();
      await sleep(100);
    }
    await mine(3);
    await tick();
    const final = await Promise.all(responses.map((r) => get(r.body.id)));
    expect(final.map((w) => w.status)).toEqual(Array(20).fill("CONFIRMED"));
    expect(await balanceOf(deployed.StandardToken, wallet)).toBe(90_000n);
  });
});
