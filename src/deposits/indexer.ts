// Scans ERC-20 Transfer logs to the hot wallet, confirms them after N blocks and rolls back on a reorg.
import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { PoolClient } from "pg";
import { Hex } from "viem";

import { BlockHeader, Chain, TransferLog } from "../chain";
import { CLOCK, Clock, describe, within } from "../common";
import { CONFIG, Config } from "../config";
import { Database } from "../database";
import { Deposits, FoundDeposit } from "./repository";

const CLOSE_TIMEOUT_MS = 5_000;

/** The chain changed while a pass was reading it. Nothing is written; the next pass starts again. */
export class ChainMovedError extends Error {
  override name = "ChainMovedError";
}

@Injectable()
export class Indexer implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;

  constructor(
    private readonly chain: Chain,
    private readonly db: Database,
    private readonly deposits: Deposits,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.indexerIntervalMs > 0) {
      this.timer = setInterval(() => void this.runOnce(), this.config.indexerIntervalMs);
    }
  }

  // Runs before the database pool closes; a pass cut off by the timeout has written nothing.
  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.running) await within(this.running, CLOSE_TIMEOUT_MS, "indexer pass").catch((err) => console.error(describe(err)));
  }

  /** One pass; passes in this process never overlap, and a failure is logged for the next one. */
  async runOnce(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        await this.tick();
      } catch (err) {
        console.error("indexer pass:", describe(err));
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /**
   * Checks the last scanned block for a reorg, scans up to one batch of new blocks and confirms deposits
   * deep enough. All in one database transaction: if anything fails, nothing of this pass is stored.
   */
  async tick(): Promise<void> {
    const tokens = [...this.config.tokenLimits.keys()];
    if (tokens.length === 0) return;
    const wallet = this.chain.address;
    const start = this.config.indexerStartBlock;

    await this.db.transaction(async (client) => {
      await this.deposits.lock(client, wallet);
      const now = this.clock.now();
      let cursor = (await this.deposits.cursor(client, wallet)) ?? start - 1n;

      if (cursor >= start) {
        const fork = await this.findFork(client, wallet, cursor);
        if (fork === null) {
          console.error(`indexer: the chain changed more than ${this.config.maxReorgDepth} blocks below block ${cursor}; stopped, needs review`);
          return;
        }
        if (fork < cursor) {
          const flagged = await this.deposits.rollBack(client, wallet, fork, now);
          console.error(`indexer: reorg, rolled back blocks ${fork + 1n} to ${cursor}`);
          if (flagged) console.error(`indexer: ${flagged} confirmed deposit(s) were in the rolled back blocks, needs review`);
          cursor = fork;
          await this.deposits.setCursor(client, wallet, cursor);
        }
      }

      const head = await this.chain.blockNumber();
      if (head > cursor) {
        const to = head < cursor + this.config.indexerBatchBlocks ? head : cursor + this.config.indexerBatchBlocks;
        await this.scan(client, wallet, tokens, cursor, to, now);
        cursor = to;
        await this.deposits.setCursor(client, wallet, cursor);
      }

      // Every PENDING row is in a scanned block, all of which were just checked against the chain.
      await this.deposits.confirm(client, wallet, head - BigInt(this.config.confirmations) + 1n, now);
    });
  }

  /**
   * The highest scanned block that is still on the chain, `start - 1` if none is, or null if the change
   * reaches deeper than the allowed reorg depth.
   */
  private async findFork(client: PoolClient, wallet: Hex, cursor: bigint): Promise<bigint | null> {
    const start = this.config.indexerStartBlock;
    for (let n = cursor; n >= start && cursor - n <= this.config.maxReorgDepth; n--) {
      const stored = await this.deposits.blockHash(client, wallet, n);
      const current = await this.chain.blockHeader(n);
      // A node that lags, or another one behind a load balancer, may not have the block yet. That is
      // unknown, not a reorg: roll nothing back and try again next pass.
      if (!current) throw new ChainMovedError(`block ${n} was not found; the node may be behind`);
      if (stored !== null && current.hash === stored) return n;
    }
    return cursor - start + 1n <= this.config.maxReorgDepth ? start - 1n : null;
  }

  private async scan(client: PoolClient, wallet: Hex, tokens: Hex[], cursor: bigint, to: bigint, now: Date): Promise<void> {
    const blocks: BlockHeader[] = [];
    let parent = await this.deposits.blockHash(client, wallet, cursor);
    for (let n = cursor + 1n; n <= to; n++) {
      const block = await this.chain.blockHeader(n);
      // Each block must follow the one before it, the first one the last block already scanned.
      if (!block || (parent !== null && block.parentHash !== parent)) throw new ChainMovedError(`block ${n} does not follow block ${n - 1n}`);
      blocks.push(block);
      parent = block.hash;
    }

    // Asked by block hash: a node without that exact block answers with an error instead of no logs.
    const logs: TransferLog[] = [];
    for (const block of blocks) logs.push(...(await this.chain.transferLogs(tokens, wallet, block.hash)));
    const hashes = new Map(blocks.map((b) => [b.number, b.hash]));
    for (const log of logs) {
      // A log from another version of a block: the node answered from a different chain than the headers.
      if (log.removed || hashes.get(log.blockNumber) !== log.blockHash) {
        throw new ChainMovedError(`a log in block ${log.blockNumber} is not from the block that was read`);
      }
    }

    await this.deposits.addBlocks(client, wallet, blocks);
    for (const found of numbered(logs)) await this.deposits.upsert(client, found, now);
  }
}

/**
 * Gives each Transfer its position among the transaction's Transfers of the same token to the wallet,
 * which does not change with the allowlist or the block. Zero-value ones are skipped.
 */
function numbered(logs: TransferLog[]): FoundDeposit[] {
  const groups = new Map<string, TransferLog[]>();
  for (const log of logs) {
    const key = `${log.txHash}:${log.token}`;
    groups.set(key, [...(groups.get(key) ?? []), log]);
  }
  const found: FoundDeposit[] = [];
  for (const txLogs of groups.values()) {
    txLogs.sort((a, b) => a.logIndex - b.logIndex);
    txLogs.forEach((log, transferIndex) => {
      if (log.value === 0n) return;
      found.push({
        token: log.token,
        from: log.from,
        to: log.to,
        amount: log.value,
        txHash: log.txHash,
        transferIndex,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        logIndex: log.logIndex,
      });
    });
  }
  return found;
}
