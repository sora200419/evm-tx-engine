import { Injectable } from "@nestjs/common";
import { PoolClient } from "pg";
import { Hex } from "viem";

import { Database } from "../database";

export type WithdrawalStatus = "PENDING" | "SUBMITTED" | "CONFIRMED" | "FAILED";
export type AttemptStatus = "SIGNED" | "SUBMITTED" | "CONFIRMED" | "FAILED" | "REPLACED";

export interface Withdrawal {
  id: string;
  idempotencyKey: string;
  requestHash: string;
  from: Hex;
  to: Hex;
  /** null for native ETH. */
  token: Hex | null;
  /** In the smallest unit: wei, or the token's own unit. */
  amount: bigint;
  status: WithdrawalStatus;
  nonce: number | null;
  errorCode: string | null;
  needsReview: boolean;
}

export interface Attempt {
  id: string;
  withdrawalId: string;
  hash: Hex;
  rawTx: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  status: AttemptStatus;
  createdAt: Date;
}

export type NewAttempt = Pick<Attempt, "withdrawalId" | "hash" | "rawTx" | "gas" | "maxFeePerGas" | "maxPriorityFeePerGas">;

interface WithdrawalRow {
  id: string;
  idempotency_key: string;
  request_hash: string;
  from_address: Hex;
  to_address: Hex;
  token_address: Hex | null;
  amount: string;
  status: WithdrawalStatus;
  nonce: string | null;
  error_code: string | null;
  needs_review: boolean;
}

interface AttemptRow {
  id: string;
  withdrawal_id: string;
  tx_hash: Hex;
  raw_tx: Hex;
  gas: string;
  max_fee_per_gas: string;
  max_priority_fee_per_gas: string;
  status: AttemptStatus;
  created_at: Date;
}

const withdrawal = (r: WithdrawalRow): Withdrawal => ({
  id: r.id,
  idempotencyKey: r.idempotency_key,
  requestHash: r.request_hash,
  from: r.from_address,
  to: r.to_address,
  token: r.token_address,
  amount: BigInt(r.amount),
  status: r.status,
  nonce: r.nonce === null ? null : Number(r.nonce),
  errorCode: r.error_code,
  needsReview: r.needs_review,
});

const attempt = (r: AttemptRow): Attempt => ({
  id: r.id,
  withdrawalId: r.withdrawal_id,
  hash: r.tx_hash,
  rawTx: r.raw_tx,
  gas: BigInt(r.gas),
  maxFeePerGas: BigInt(r.max_fee_per_gas),
  maxPriorityFeePerGas: BigInt(r.max_priority_fee_per_gas),
  status: r.status,
  createdAt: r.created_at,
});

const OPEN = `status IN ('PENDING', 'SUBMITTED')`;

@Injectable()
export class Withdrawals {
  constructor(private readonly db: Database) {}

  /** Returns null when the idempotency key already exists. */
  async insert(w: {
    id: string;
    idempotencyKey: string;
    requestHash: string;
    chainId: number;
    from: string;
    to: string;
    token: string | null;
    amount: bigint;
    at: Date;
  }): Promise<Withdrawal | null> {
    const rows = await this.db.query<WithdrawalRow>(
      `INSERT INTO withdrawals (id, idempotency_key, request_hash, chain_id, from_address, to_address, token_address, amount, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $9, $9)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [w.id, w.idempotencyKey, w.requestHash, w.chainId, w.from, w.to, w.token, w.amount.toString(), w.at],
    );
    return rows[0] ? withdrawal(rows[0]) : null;
  }

  async find(id: string): Promise<Withdrawal | null> {
    const rows = await this.db.query<WithdrawalRow>("SELECT * FROM withdrawals WHERE id = $1", [id]);
    return rows[0] ? withdrawal(rows[0]) : null;
  }

  async findByKey(key: string): Promise<Withdrawal | null> {
    const rows = await this.db.query<WithdrawalRow>("SELECT * FROM withdrawals WHERE idempotency_key = $1", [key]);
    return rows[0] ? withdrawal(rows[0]) : null;
  }

  async attempts(withdrawalId: string): Promise<Attempt[]> {
    const rows = await this.db.query<AttemptRow>("SELECT * FROM tx_attempts WHERE withdrawal_id = $1 ORDER BY id", [withdrawalId]);
    return rows.map(attempt);
  }

  /**
   * A withdrawal and its attempts as of one moment. One statement on purpose: two separate reads
   * can straddle a commit and show attempts on a withdrawal that still has no nonce.
   */
  async snapshot(id: string): Promise<{ withdrawal: Withdrawal; attempts: Attempt[] } | null> {
    const rows = await this.db.query<WithdrawalRow & { attempts: AttemptRow[] }>(
      `SELECT w.*,
              coalesce((SELECT json_agg(json_build_object(
                          'id', a.id::text, 'withdrawal_id', a.withdrawal_id, 'tx_hash', a.tx_hash, 'raw_tx', a.raw_tx,
                          'gas', a.gas::text, 'max_fee_per_gas', a.max_fee_per_gas::text,
                          'max_priority_fee_per_gas', a.max_priority_fee_per_gas::text,
                          'status', a.status, 'created_at', a.created_at) ORDER BY a.id)
                          FROM tx_attempts a WHERE a.withdrawal_id = w.id), '[]') AS attempts
         FROM withdrawals w WHERE w.id = $1`,
      [id],
    );
    if (!rows[0]) return null;
    // JSON carries the timestamp as text.
    const attempts = rows[0].attempts.map((a) => attempt({ ...a, created_at: new Date(a.created_at) }));
    return { withdrawal: withdrawal(rows[0]), attempts };
  }

  /** Signed and not yet final, oldest nonce first. */
  async inFlight(from: string): Promise<Withdrawal[]> {
    const rows = await this.db.query<WithdrawalRow>(
      `SELECT * FROM withdrawals WHERE from_address = $1 AND nonce IS NOT NULL AND ${OPEN} ORDER BY nonce`,
      [from],
    );
    return rows.map(withdrawal);
  }

  /** Records a signing try, which moves the row to the back of the sweep. */
  async touch(id: string, at: Date): Promise<void> {
    await this.db.query("UPDATE withdrawals SET updated_at = $2 WHERE id = $1", [id, at]);
  }

  /**
   * Accepted but never signed: their queue job was lost or ran out of retries. Least recently tried
   * first, so rows that keep failing cannot fill every batch.
   */
  async unsigned(from: string, createdBefore: Date): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT id FROM withdrawals WHERE from_address = $1 AND status = 'PENDING' AND nonce IS NULL AND created_at <= $2
        ORDER BY updated_at LIMIT 100`,
      [from, createdBefore],
    );
    return rows.map((r) => r.id);
  }

  async highestNonce(from: string): Promise<number | null> {
    const rows = await this.db.query<{ max: string | null }>("SELECT max(nonce) AS max FROM withdrawals WHERE from_address = $1", [from]);
    return rows[0].max === null ? null : Number(rows[0].max);
  }

  /** Units of one token that signed, not yet mined transactions will move. */
  async reservedToken(from: string, token: string, minedCount: number): Promise<bigint> {
    const rows = await this.db.query<{ total: string }>(
      `SELECT coalesce(sum(amount), 0)::text AS total FROM withdrawals
        WHERE from_address = $1 AND token_address = $2 AND nonce >= $3 AND ${OPEN}`,
      [from, token, minedCount],
    );
    return BigInt(rows[0].total);
  }

  /** Worst-case ETH cost of signed transactions that are not mined yet (nonce >= minedCount). */
  async reserved(from: string, minedCount: number): Promise<bigint> {
    const rows = await this.db.query<{ total: string }>(
      // A token amount is not ETH: only its gas is.
      `SELECT coalesce(sum(CASE WHEN w.token_address IS NULL THEN w.amount ELSE 0 END + a.cost), 0)::text AS total
         FROM withdrawals w
         JOIN LATERAL (SELECT max(gas * max_fee_per_gas) AS cost FROM tx_attempts WHERE withdrawal_id = w.id) a ON true
        WHERE w.from_address = $1 AND w.nonce >= $2 AND w.status IN ('PENDING', 'SUBMITTED')`,
      [from, minedCount],
    );
    return BigInt(rows[0].total);
  }

  private async insertAttempt(client: PoolClient, a: NewAttempt, at: Date): Promise<void> {
    await client.query(
      `INSERT INTO tx_attempts (withdrawal_id, tx_hash, raw_tx, gas, max_fee_per_gas, max_priority_fee_per_gas, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'SIGNED', $7)`,
      [a.withdrawalId, a.hash, a.rawTx, a.gas.toString(), a.maxFeePerGas.toString(), a.maxPriorityFeePerGas.toString(), at],
    );
  }

  /** Stores the nonce and the signed transaction together, before anything is broadcast. */
  async assignNonce(nonce: number, signed: NewAttempt, at: Date): Promise<boolean> {
    return this.db.transaction(async (client) => {
      const updated = await client.query(
        `UPDATE withdrawals SET nonce = $2, updated_at = $3 WHERE id = $1 AND status = 'PENDING' AND nonce IS NULL`,
        [signed.withdrawalId, nonce, at],
      );
      if (!updated.rowCount) return false;
      await this.insertAttempt(client, signed, at);
      return true;
    });
  }

  /** Adds a fee-bumped transaction, only while the withdrawal is still open. */
  async addReplacement(signed: NewAttempt, at: Date): Promise<boolean> {
    return this.db.transaction(async (client) => {
      const open = await client.query(`SELECT 1 FROM withdrawals WHERE id = $1 AND ${OPEN} FOR UPDATE`, [signed.withdrawalId]);
      if (!open.rowCount) return false;
      await this.insertAttempt(client, signed, at);
      return true;
    });
  }

  async markSubmitted(withdrawalId: string, attemptId: string, at: Date): Promise<void> {
    await this.db.transaction(async (client) => {
      await client.query(`UPDATE withdrawals SET status = 'SUBMITTED', updated_at = $2 WHERE id = $1 AND status = 'PENDING'`, [withdrawalId, at]);
      await client.query(`UPDATE tx_attempts SET status = 'SUBMITTED' WHERE id = $1 AND status = 'SIGNED'`, [attemptId]);
    });
  }

  /** Fails a withdrawal that never got a nonce, so nothing can have been sent for it. */
  async failUnsigned(id: string, errorCode: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE withdrawals SET status = 'FAILED', error_code = $2, updated_at = $3 WHERE id = $1 AND status = 'PENDING' AND nonce IS NULL`,
      [id, errorCode, at],
    );
  }

  /** One attempt was mined: it decides the outcome, every other attempt is REPLACED. */
  async finalize(withdrawalId: string, minedAttemptId: string, succeeded: boolean, at: Date): Promise<void> {
    const status = succeeded ? "CONFIRMED" : "FAILED";
    await this.db.transaction(async (client) => {
      const updated = await client.query(
        `UPDATE withdrawals SET status = $2, error_code = $3, needs_review = false, updated_at = $4 WHERE id = $1 AND ${OPEN}`,
        [withdrawalId, status, succeeded ? null : "REVERTED_ON_CHAIN", at],
      );
      if (!updated.rowCount) return;
      await client.query(
        `UPDATE tx_attempts SET status = CASE WHEN id = $2::bigint THEN $3::text ELSE 'REPLACED' END WHERE withdrawal_id = $1`,
        [withdrawalId, minedAttemptId, status],
      );
    });
  }

  async setNeedsReview(id: string, at: Date): Promise<void> {
    await this.db.query(`UPDATE withdrawals SET needs_review = true, updated_at = $2 WHERE id = $1 AND ${OPEN}`, [id, at]);
  }
}
