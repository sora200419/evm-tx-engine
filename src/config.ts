import { getAddress, Hex, isAddress } from "viem";
import { z } from "zod";

const integer = z.string().regex(/^\d+$/, "must be a non-negative integer");

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RPC_URL: z.string().min(1),
  HOT_WALLET_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32 byte hex key"),
  API_KEY: z.string().min(16, "must be at least 16 characters"),
  MAX_WITHDRAWAL_WEI: integer.default("1000000000000000000"),
  /**
   * The ERC-20 tokens that may be withdrawn, and whose deposits to the hot wallet are recorded (from the
   * blocks scanned after a token is added), each with its per-withdrawal limit in the token's
   * smallest unit: "0xToken:1000000,0xOther:5000". Empty turns token withdrawals off.
   */
  TOKEN_LIMITS: z
    .string()
    .default("")
    .refine(
      (v) => v === "" || v.split(",").every((entry) => /^0x[0-9a-fA-F]{40}:[1-9]\d*$/.test(entry) && isAddress(entry.split(":")[0])),
      'must be "address:limit" pairs separated by commas, limits as plain integers',
    )
    // Otherwise the last entry would silently win and could raise a limit.
    .refine((v) => {
      const addresses = v.split(",").filter(Boolean).map((entry) => entry.split(":")[0].toLowerCase());
      return new Set(addresses).size === addresses.length;
    }, "lists a token twice"),
  MAX_FEE_PER_GAS_WEI: integer.default("500000000000"),
  CONFIRMATIONS: integer.default("3"),
  STUCK_AFTER_MS: integer.default("60000"),
  /** 0 turns the background monitor off (tests call it directly). */
  MONITOR_INTERVAL_MS: integer.default("5000"),
  QUEUE_NAME: z.string().regex(/^[\w-]+$/).default("withdrawals"),
  /** First block the deposit indexer scans when it has no cursor yet. */
  INDEXER_START_BLOCK: integer.default("0"),
  INDEXER_BATCH_BLOCKS: integer.default("100"),
  /** 0 turns the background indexer off (tests call it directly). */
  INDEXER_INTERVAL_MS: integer.default("5000"),
  /** A deeper reorg stops the indexer instead of rolling that far back. */
  MAX_REORG_DEPTH: integer.default("64"),
  PORT: integer.default("3000"),
});

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  rpcUrl: string;
  privateKey: `0x${string}`;
  apiKey: string;
  maxWithdrawalWei: bigint;
  /** Allowed tokens (checksummed address) and their per-withdrawal limits. */
  tokenLimits: Map<Hex, bigint>;
  maxFeePerGasWei: bigint;
  confirmations: number;
  stuckAfterMs: number;
  monitorIntervalMs: number;
  queueName: string;
  indexerStartBlock: bigint;
  indexerBatchBlocks: bigint;
  indexerIntervalMs: number;
  maxReorgDepth: bigint;
  port: number;
}

export const CONFIG = Symbol("CONFIG");

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Names and reasons only, never the values.
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const v = parsed.data;
  return {
    databaseUrl: v.DATABASE_URL,
    redisUrl: v.REDIS_URL,
    rpcUrl: v.RPC_URL,
    privateKey: v.HOT_WALLET_PRIVATE_KEY as `0x${string}`,
    apiKey: v.API_KEY,
    maxWithdrawalWei: BigInt(v.MAX_WITHDRAWAL_WEI),
    tokenLimits: new Map(
      v.TOKEN_LIMITS.split(",")
        .filter(Boolean)
        .map((entry) => [getAddress(entry.split(":")[0]), BigInt(entry.split(":")[1])]),
    ),
    maxFeePerGasWei: BigInt(v.MAX_FEE_PER_GAS_WEI),
    confirmations: Math.max(1, Number(v.CONFIRMATIONS)),
    stuckAfterMs: Number(v.STUCK_AFTER_MS),
    monitorIntervalMs: Number(v.MONITOR_INTERVAL_MS),
    queueName: v.QUEUE_NAME,
    indexerStartBlock: BigInt(v.INDEXER_START_BLOCK),
    indexerBatchBlocks: BigInt(Math.max(1, Number(v.INDEXER_BATCH_BLOCKS))),
    indexerIntervalMs: Number(v.INDEXER_INTERVAL_MS),
    maxReorgDepth: BigInt(v.MAX_REORG_DEPTH),
    port: Number(v.PORT),
  };
}
