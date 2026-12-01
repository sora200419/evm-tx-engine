// Deposit rows, scanned block hashes and the scan cursor. Writes take the indexer's transaction client.
import { Injectable } from "@nestjs/common";
import { PoolClient } from "pg";
import { Hex } from "viem";

import { BlockHeader, CHAIN_ID } from "../chain";
import { Database } from "../database";

export type DepositStatus = "PENDING" | "CONFIRMED" | "ORPHANED";

export interface Deposit {
  token: Hex;
  from: Hex;
  to: Hex;
  amount: bigint;
  txHash: Hex;
  transferIndex: number;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  status: DepositStatus;
  needsReview: boolean;
}

export type FoundDeposit = Omit<Deposit, "status" | "needsReview">;

interface DepositRow {
  token_address: Hex;
  from_address: Hex;
  to_address: Hex;
  amount: string;
  tx_hash: Hex;
  transfer_index: number;
  block_number: string;
  block_hash: Hex;
  log_index: number;
  status: DepositStatus;
  needs_review: boolean;
}

const deposit = (r: DepositRow): Deposit => ({
  token: r.token_address,
  from: r.from_address,
  to: r.to_address,
  amount: BigInt(r.amount),
  txHash: r.tx_hash,
  transferIndex: r.transfer_index,
  blockNumber: BigInt(r.block_number),
  blockHash: r.block_hash,
  logIndex: r.log_index,
  status: r.status,
  needsReview: r.needs_review,
});

@Injectable()
export class Deposits {
  constructor(private readonly db: Database) {}

  /** Serialises indexing of one wallet across processes until the transaction ends. */
  async lock(client: PoolClient, wallet: Hex): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(727275, hashtext($1))", [`${CHAIN_ID}:${wallet}`]);
  }

  async cursor(client: PoolClient, wallet: Hex): Promise<bigint | null> {
    const { rows } = await client.query<{ last_block: string }>(
      "SELECT last_block FROM index_cursors WHERE chain_id = $1 AND wallet_address = $2",
      [CHAIN_ID, wallet],
    );
    return rows.length ? BigInt(rows[0].last_block) : null;
  }

  async setCursor(client: PoolClient, wallet: Hex, block: bigint): Promise<void> {
    await client.query(
      `INSERT INTO index_cursors (chain_id, wallet_address, last_block) VALUES ($1, $2, $3)
       ON CONFLICT (chain_id, wallet_address) DO UPDATE SET last_block = EXCLUDED.last_block`,
      [CHAIN_ID, wallet, block.toString()],
    );
  }

  async blockHash(client: PoolClient, wallet: Hex, number: bigint): Promise<Hex | null> {
    const { rows } = await client.query<{ hash: Hex }>(
      "SELECT hash FROM indexed_blocks WHERE chain_id = $1 AND wallet_address = $2 AND number = $3",
      [CHAIN_ID, wallet, number.toString()],
    );
    return rows.length ? rows[0].hash : null;
  }

  /** A block stored twice means two passes overlapped: the primary key makes that an error. */
  async addBlocks(client: PoolClient, wallet: Hex, blocks: BlockHeader[]): Promise<void> {
    for (const b of blocks) {
      await client.query(
        "INSERT INTO indexed_blocks (chain_id, wallet_address, number, hash, parent_hash) VALUES ($1, $2, $3, $4, $5)",
        [CHAIN_ID, wallet, b.number.toString(), b.hash, b.parentHash],
      );
    }
  }

  /**
   * Undoes everything above `fork`. Unconfirmed deposits become ORPHANED. A CONFIRMED one may already
   * have been credited, so it is not changed but flagged for a person.
   * @returns the number of confirmed deposits that were in the rolled back blocks
   */
  async rollBack(client: PoolClient, wallet: Hex, fork: bigint, at: Date): Promise<number> {
    const values = [CHAIN_ID, wallet, fork.toString(), at];
    await client.query(
      `UPDATE deposits SET status = 'ORPHANED', updated_at = $4
       WHERE chain_id = $1 AND to_address = $2 AND block_number > $3 AND status = 'PENDING'`,
      values,
    );
    const flagged = await client.query(
      `UPDATE deposits SET needs_review = true, updated_at = $4
       WHERE chain_id = $1 AND to_address = $2 AND block_number > $3 AND status = 'CONFIRMED'`,
      values,
    );
    await client.query("DELETE FROM indexed_blocks WHERE chain_id = $1 AND wallet_address = $2 AND number > $3", values.slice(0, 3));
    return flagged.rowCount ?? 0;
  }

  /**
   * Inserts a found deposit, or updates the row it already has. A transaction put into another block by
   * a reorg keeps its row: an ORPHANED one becomes PENDING again. If what it moved differs, a person checks.
   */
  async upsert(client: PoolClient, d: FoundDeposit, at: Date): Promise<void> {
    await client.query(
      `INSERT INTO deposits (chain_id, token_address, from_address, to_address, amount, tx_hash, transfer_index,
                             block_number, block_hash, log_index, status, needs_review, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PENDING', false, $11, $11)
       ON CONFLICT (chain_id, to_address, tx_hash, token_address, transfer_index) DO UPDATE SET
         block_number = EXCLUDED.block_number,
         block_hash   = EXCLUDED.block_hash,
         log_index    = EXCLUDED.log_index,
         status       = CASE WHEN deposits.status = 'ORPHANED' THEN 'PENDING' ELSE deposits.status END,
         needs_review = deposits.needs_review
                        OR deposits.from_address <> EXCLUDED.from_address
                        OR deposits.amount <> EXCLUDED.amount,
         updated_at   = EXCLUDED.updated_at`,
      [
        CHAIN_ID,
        d.token,
        d.from,
        d.to,
        d.amount.toString(),
        d.txHash,
        d.transferIndex,
        d.blockNumber.toString(),
        d.blockHash,
        d.logIndex,
        at,
      ],
    );
  }

  /** PENDING deposits at or below `lastConfirmedBlock` become CONFIRMED. */
  async confirm(client: PoolClient, wallet: Hex, lastConfirmedBlock: bigint, at: Date): Promise<void> {
    await client.query(
      `UPDATE deposits SET status = 'CONFIRMED', updated_at = $4
       WHERE chain_id = $1 AND to_address = $2 AND status = 'PENDING' AND block_number <= $3`,
      [CHAIN_ID, wallet, lastConfirmedBlock.toString(), at],
    );
  }

  async list(wallet: Hex, status?: DepositStatus): Promise<Deposit[]> {
    const rows = await this.db.query<DepositRow>(
      `SELECT * FROM deposits WHERE chain_id = $1 AND to_address = $2 AND ($3::text IS NULL OR status = $3)
       ORDER BY block_number DESC, log_index DESC LIMIT 100`,
      [CHAIN_ID, wallet, status ?? null],
    );
    return rows.map(deposit);
  }
}
