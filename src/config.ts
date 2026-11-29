import { z } from "zod";

const integer = z.string().regex(/^\d+$/, "must be a non-negative integer");

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  RPC_URL: z.string().min(1),
  HOT_WALLET_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32 byte hex key"),
  API_KEY: z.string().min(16, "must be at least 16 characters"),
  MAX_WITHDRAWAL_WEI: integer.default("1000000000000000000"),
  MAX_FEE_PER_GAS_WEI: integer.default("500000000000"),
  CONFIRMATIONS: integer.default("3"),
  STUCK_AFTER_MS: integer.default("60000"),
  /** 0 turns the background monitor off (tests call it directly). */
  MONITOR_INTERVAL_MS: integer.default("5000"),
  QUEUE_NAME: z.string().regex(/^[\w-]+$/).default("withdrawals"),
  PORT: integer.default("3000"),
});

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  rpcUrl: string;
  privateKey: `0x${string}`;
  apiKey: string;
  maxWithdrawalWei: bigint;
  maxFeePerGasWei: bigint;
  confirmations: number;
  stuckAfterMs: number;
  monitorIntervalMs: number;
  queueName: string;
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
    maxFeePerGasWei: BigInt(v.MAX_FEE_PER_GAS_WEI),
    confirmations: Math.max(1, Number(v.CONFIRMATIONS)),
    stuckAfterMs: Number(v.STUCK_AFTER_MS),
    monitorIntervalMs: Number(v.MONITOR_INTERVAL_MS),
    queueName: v.QUEUE_NAME,
    port: Number(v.PORT),
  };
}
