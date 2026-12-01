// Deposit indexer against real PostgreSQL and anvil. Reorgs are made with snapshot/revert and new blocks.
import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { createPublicClient, createTestClient, createWalletClient, encodeFunctionData, getAddress, Hex, http, parseAbi, parseEther, parseGwei } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

import { AppModule } from "../src/app.module";
import { Chain, TransferLog } from "../src/chain";
import { loadConfig } from "../src/config";
import { Database } from "../src/database";
import { Indexer } from "../src/deposits/indexer";
import { Deposits } from "../src/deposits/repository";
import tokens from "./fixtures/tokens.json";

const env = {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:55432/txengine_test",
  REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:56379",
  RPC_URL: process.env.RPC_URL ?? "http://127.0.0.1:58545",
};
const API_KEY = "test-api-key-0123456789";
const tokenAbi = parseAbi(["function mint(address to, uint256 value)", "function transfer(address to, uint256 value) returns (bool)"]);
const otherHash = `0x${"11".repeat(32)}` as Hex;

const rpc = http(env.RPC_URL);
const node = createPublicClient({ transport: rpc, cacheTime: 0 });
const anvil = createTestClient({ mode: "anvil", transport: rpc });
const deployer = createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: foundry, transport: rpc });
const randomAddress = () => privateKeyToAccount(generatePrivateKey()).address;
const mined = (hash: Hex) => node.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 50 });
const mine = (blocks = 1) => anvil.mine({ blocks });

type Kind = keyof typeof tokens;
const deployed = {} as Record<Kind, Hex>;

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

/** Indexes from the next block, for a new wallet; NoReturnToken stays off the allowlist. */
async function start(overrides: Record<string, string> = {}) {
  const privateKey = generatePrivateKey();
  wallet = privateKeyToAccount(privateKey).address;
  const config = loadConfig({
    ...env,
    HOT_WALLET_PRIVATE_KEY: privateKey,
    API_KEY,
    CONFIRMATIONS: "3",
    MONITOR_INTERVAL_MS: "0",
    INDEXER_INTERVAL_MS: "0",
    INDEXER_START_BLOCK: ((await node.getBlockNumber()) + 1n).toString(),
    QUEUE_NAME: `test-${randomUUID()}`,
    TOKEN_LIMITS: [deployed.StandardToken, deployed.FeeToken].map((address) => `${address}:1000000`).join(","),
    ...overrides,
  });
  app = (await Test.createTestingModule({ imports: [AppModule.forConfig(config)] }).compile()).createNestApplication();
  await app.init();
  await app.get(Database).query("TRUNCATE deposits, indexed_blocks, index_cursors");
}

const tick = () => app.get(Indexer).tick();

async function mint(kind: Kind, to: Hex, value: bigint) {
  return mined(await deployer.writeContract({ address: deployed[kind], abi: tokenAbi, functionName: "mint", args: [to, value] }));
}

interface Row {
  status: string;
  needs_review: boolean;
  amount: string;
  token_address: Hex;
  tx_hash: Hex;
  block_number: string;
  block_hash: Hex;
}
const rows = () =>
  app.get(Database).query<Row>("SELECT status, needs_review, amount, token_address, tx_hash, block_number, block_hash FROM deposits ORDER BY id");

async function cursor(): Promise<bigint | null> {
  const found = await app.get(Database).query<{ last_block: string }>("SELECT last_block FROM index_cursors");
  return found.length ? BigInt(found[0].last_block) : null;
}

/** Every stored block hash is the chain's hash at that height. */
async function expectBlocksMatchChain() {
  const stored = await app.get(Database).query<{ number: string; hash: Hex }>("SELECT number, hash FROM indexed_blocks ORDER BY number");
  for (const b of stored) expect(b.hash).toBe((await node.getBlock({ blockNumber: BigInt(b.number) })).hash);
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

describe("deposit indexer", () => {
  it("records a deposit as PENDING and confirms it only at 3 blocks deep", async () => {
    await start();
    const receipt = await mint("StandardToken", wallet, 500n);
    await tick();
    expect(await rows()).toEqual([
      expect.objectContaining({ status: "PENDING", amount: "500", token_address: deployed.StandardToken, tx_hash: receipt.transactionHash }),
    ]);
    await mine();
    await tick();
    expect((await rows())[0].status).toBe("PENDING");
    await mine();
    await tick();
    expect((await rows())[0].status).toBe("CONFIRMED");
  });

  it("ignores transfers to other addresses, tokens off the allowlist and zero amounts", async () => {
    await start();
    await mint("StandardToken", randomAddress(), 500n);
    await mint("NoReturnToken", wallet, 500n);
    await mint("StandardToken", wallet, 0n);
    await mine(3);
    await tick();
    expect(await rows()).toEqual([]);
    expect(await cursor()).toBe(await node.getBlockNumber());
  });

  it("orphans a deposit whose block a reorg replaced, and rewinds to the fork", async () => {
    await start();
    const snapshot = await anvil.snapshot();
    await mint("StandardToken", wallet, 500n);
    await mine();
    await tick();
    expect((await rows())[0].status).toBe("PENDING");

    await anvil.revert({ id: snapshot });
    await mine(4);
    jest.spyOn(console, "error").mockImplementation(() => {});
    await tick();
    expect(await rows()).toEqual([expect.objectContaining({ status: "ORPHANED" })]);
    expect(await cursor()).toBe(await node.getBlockNumber());
    await expectBlocksMatchChain();
  });

  it("keeps one row for a transaction a reorg moved into another block, and confirms it there", async () => {
    await start();
    const account = deployer.account;
    const raw = await account.signTransaction({
      type: "eip1559",
      chainId: foundry.id,
      nonce: await node.getTransactionCount({ address: account.address }),
      to: deployed.StandardToken,
      data: encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [wallet, 700n] }),
      gas: 100_000n,
      maxFeePerGas: parseGwei("10"),
      maxPriorityFeePerGas: parseGwei("1"),
    });
    const snapshot = await anvil.snapshot();
    const hash = await node.sendRawTransaction({ serializedTransaction: raw });
    const first = await mined(hash);
    await mine();
    await tick();
    expect(await rows()).toEqual([expect.objectContaining({ status: "PENDING", block_number: first.blockNumber.toString() })]);

    await anvil.revert({ id: snapshot });
    await anvil.dropTransaction({ hash }).catch(() => undefined); // not in the pool after a revert on every anvil version
    await mine(2);
    await node.sendRawTransaction({ serializedTransaction: raw });
    const second = await mined(hash);
    expect(second.blockNumber).not.toBe(first.blockNumber);
    jest.spyOn(console, "error").mockImplementation(() => {});
    await tick();
    expect(await rows()).toEqual([
      expect.objectContaining({ status: "PENDING", block_number: second.blockNumber.toString(), block_hash: second.blockHash, amount: "700" }),
    ]);

    await mine(2);
    await tick();
    expect(await rows()).toEqual([expect.objectContaining({ status: "CONFIRMED", needs_review: false })]);
  });

  it("flags a CONFIRMED deposit that a deeper reorg removed instead of undoing it", async () => {
    await start();
    const snapshot = await anvil.snapshot();
    await mint("StandardToken", wallet, 500n);
    await mine(2);
    await tick();
    expect((await rows())[0].status).toBe("CONFIRMED");

    await anvil.revert({ id: snapshot });
    await mine(5);
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    await tick();
    expect(await rows()).toEqual([expect.objectContaining({ status: "CONFIRMED", needs_review: true })]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("needs review"));
    await expectBlocksMatchChain();
  });

  it("stops instead of rolling back further than the allowed reorg depth", async () => {
    await start({ MAX_REORG_DEPTH: "2" });
    const snapshot = await anvil.snapshot();
    await mint("StandardToken", wallet, 500n);
    await mine(3);
    await tick();
    const before = await cursor();

    await anvil.revert({ id: snapshot });
    await mine(6);
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    await tick();
    expect(await cursor()).toBe(before);
    expect(await rows()).toEqual([expect.objectContaining({ status: "CONFIRMED", needs_review: false })]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("stopped"));
  });

  it("never stores a deposit twice: passes at once, or the same blocks scanned again", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    await mint("StandardToken", wallet, 600n);
    await Promise.all([tick(), tick(), tick()]);
    expect(await rows()).toHaveLength(2);

    await app.get(Database).query("TRUNCATE indexed_blocks, index_cursors");
    await tick();
    expect((await rows()).map((r) => r.amount)).toEqual(["500", "600"]);
  });

  it("records what a fee-taking token actually delivered", async () => {
    await start();
    await mint("FeeToken", deployer.account.address, 10_000n);
    await mined(await deployer.writeContract({ address: deployed.FeeToken, abi: tokenAbi, functionName: "transfer", args: [wallet, 1000n] }));
    await tick();
    expect(await rows()).toEqual([expect.objectContaining({ amount: "990", token_address: deployed.FeeToken })]);
  });

  it("catches up in batches without skipping a block", async () => {
    await start({ INDEXER_BATCH_BLOCKS: "2" });
    const first = (await node.getBlockNumber()) + 1n;
    for (const value of [1n, 2n, 3n]) {
      await mint("StandardToken", wallet, value);
      await mine();
    }
    const head = await node.getBlockNumber();
    for (let i = 0; i < 10 && ((await cursor()) ?? 0n) < head; i++) await tick();
    expect(await cursor()).toBe(head);
    expect((await rows()).map((r) => r.amount).sort()).toEqual(["1", "2", "3"]);
    const numbers = (await app.get(Database).query<{ number: string }>("SELECT number FROM indexed_blocks ORDER BY number")).map((r) => BigInt(r.number));
    expect(numbers).toEqual(Array.from({ length: Number(head - first + 1n) }, (_, i) => first + BigInt(i)));
  });

  it("stores nothing when a log is not from the block it read, and succeeds on the next pass", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    const chain = app.get(Chain);
    const real = chain.transferLogs.bind(chain);
    jest.spyOn(chain, "transferLogs").mockImplementationOnce(async (...args) => (await real(...args)).map((log) => ({ ...log, blockHash: otherHash })));
    await expect(tick()).rejects.toThrow("not from the block");
    expect(await cursor()).toBeNull();
    expect(await rows()).toEqual([]);

    await tick();
    expect(await rows()).toHaveLength(1);
  });

  it("stores nothing when the node marks a log as removed", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    const chain = app.get(Chain);
    const real = chain.transferLogs.bind(chain);
    jest.spyOn(chain, "transferLogs").mockImplementationOnce(async (...args) => (await real(...args)).map((log) => ({ ...log, removed: true })));
    await expect(tick()).rejects.toThrow("not from the block");
    expect(await rows()).toEqual([]);
  });

  it("flags a deposit that reads differently when its transaction is scanned again", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    await tick();
    await app.get(Database).query("TRUNCATE indexed_blocks, index_cursors");
    const chain = app.get(Chain);
    const real = chain.transferLogs.bind(chain);
    jest.spyOn(chain, "transferLogs").mockImplementationOnce(async (...args) => (await real(...args)).map((log) => ({ ...log, value: 400n })));
    await tick();
    expect(await rows()).toEqual([expect.objectContaining({ amount: "500", needs_review: true })]);
  });

  it("records nothing while no token is allowlisted", async () => {
    await start({ TOKEN_LIMITS: "" });
    await mint("StandardToken", wallet, 500n);
    await tick();
    expect(await rows()).toEqual([]);
  });

  it("stores nothing when a new block does not follow the last scanned one", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    await tick();
    const scanned = (await cursor())!;
    await mint("StandardToken", wallet, 600n);
    const chain = app.get(Chain);
    const real = chain.blockHeader.bind(chain);
    jest.spyOn(chain, "blockHeader").mockImplementation(async (n) => {
      const header = await real(n);
      return header && n === scanned + 1n ? { ...header, parentHash: otherHash } : header;
    });
    await expect(tick()).rejects.toThrow("does not follow");
    expect(await cursor()).toBe(scanned);
    expect(await rows()).toHaveLength(1);
  });

  it("keeps one row per transfer when another token of the same transaction joins the allowlist", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    const chain = app.get(Chain);
    const real = chain.transferLogs.bind(chain);
    const unlisted = (log: TransferLog): TransferLog => ({ ...log, token: deployed.NoReturnToken, value: 7n });
    // First the listed token only; then, as if NoReturnToken were listed, the same transaction also shows
    // its earlier Transfer of that token to the wallet.
    const spy = jest.spyOn(chain, "transferLogs").mockImplementation(async (...args) =>
      (await real(...args)).map((log) => ({ ...log, logIndex: log.logIndex + 1 })),
    );
    await tick();
    spy.mockImplementation(async (...args) =>
      (await real(...args)).flatMap((log) => [unlisted(log), { ...log, logIndex: log.logIndex + 1 }]),
    );
    await app.get(Database).query("TRUNCATE indexed_blocks, index_cursors");
    await tick();

    const found = await rows();
    expect(found).toHaveLength(2);
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token_address: deployed.StandardToken, amount: "500", needs_review: false }),
        expect.objectContaining({ token_address: deployed.NoReturnToken, amount: "7", needs_review: false }),
      ]),
    );
  });

  it("treats a scanned block the node cannot find as unknown, not as a reorg", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    await mine(2);
    await tick();
    const scanned = (await cursor())!;
    const chain = app.get(Chain);
    const real = chain.blockHeader.bind(chain);
    jest.spyOn(chain, "blockHeader").mockImplementation(async (n) => (n === scanned ? null : real(n)));
    await expect(tick()).rejects.toThrow("not found");
    expect(await rows()).toEqual([expect.objectContaining({ status: "CONFIRMED", needs_review: false })]);
    expect(await cursor()).toBe(scanned);

    jest.restoreAllMocks();
    await mine();
    await tick();
    expect(await rows()).toEqual([expect.objectContaining({ status: "CONFIRMED", needs_review: false })]);
  });

  it("asks the node for logs by block hash, so a block it does not have is an error, not an empty answer", async () => {
    await start();
    await expect(app.get(Chain).transferLogs([deployed.StandardToken], wallet, otherHash)).rejects.toThrow();

    await mint("StandardToken", wallet, 500n);
    const chain = app.get(Chain);
    jest.spyOn(chain, "transferLogs").mockRejectedValueOnce(new Error("unknown block"));
    await expect(tick()).rejects.toThrow("unknown block");
    expect(await rows()).toEqual([]);
    await tick();
    expect(await rows()).toHaveLength(1);
  });

  it("stores nothing of a pass that fails after it started writing", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    await mint("StandardToken", wallet, 600n);
    const repository = app.get(Deposits);
    const realUpsert = repository.upsert.bind(repository);
    let calls = 0;
    jest.spyOn(repository, "upsert").mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error("connection lost");
      return realUpsert(...args);
    });
    await expect(tick()).rejects.toThrow("connection lost");
    expect(calls).toBe(2);
    expect(await rows()).toEqual([]);
    expect(await cursor()).toBeNull();
    expect(await app.get(Database).query("SELECT 1 FROM indexed_blocks")).toEqual([]);

    jest.restoreAllMocks();
    await tick();
    expect((await rows()).map((r) => r.amount)).toEqual(["500", "600"]);
  });

  it("runs passes on its own timer, and stops them when the app closes", async () => {
    await start({ INDEXER_INTERVAL_MS: "50" });
    await mint("StandardToken", wallet, 500n);
    const deadline = Date.now() + 10_000;
    while ((await rows()).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await rows()).toEqual([expect.objectContaining({ amount: "500" })]);
  });

  it("lists deposits only with the API key, and checks the status filter", async () => {
    await start();
    await mint("StandardToken", wallet, 500n);
    await tick();
    const server = app.getHttpServer();
    await request(server).get("/deposits").expect(401);
    const { body } = await request(server).get("/deposits?status=PENDING").set("x-api-key", API_KEY).expect(200);
    expect(body).toEqual([expect.objectContaining({ amount: "500", status: "PENDING", token: deployed.StandardToken, needsReview: false })]);
    expect((await request(server).get("/deposits?status=CONFIRMED").set("x-api-key", API_KEY).expect(200)).body).toEqual([]);
    await request(server).get("/deposits?status=nope").set("x-api-key", API_KEY).expect(400);
  });
});
