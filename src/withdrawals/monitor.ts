// Watches signed transactions: confirms them, sends dropped ones again and fee-bumps stuck ones.
import { Inject, Injectable } from "@nestjs/common";

import { Chain, Receipt } from "../chain";
import { CLOCK, Clock, describe } from "../common";
import { CONFIG, Config } from "../config";
import { WalletLock } from "../wallet-lock";
import { replacementFees } from "./fees";
import { Attempt, Withdrawal, Withdrawals } from "./repository";
import { Sender } from "./sender";
import { movedTokens, transactionFor } from "./transfers";

const LOOKUPS = 3;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

@Injectable()
export class Monitor {
  constructor(
    private readonly chain: Chain,
    private readonly withdrawals: Withdrawals,
    private readonly sender: Sender,
    private readonly lock: WalletLock,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** One pass over everything in flight. A failure on one withdrawal does not stop the others. */
  async tick(): Promise<void> {
    for (const w of await this.withdrawals.inFlight(this.chain.address)) {
      try {
        await this.check(w);
      } catch (err) {
        console.error(`monitor ${w.id}:`, describe(err));
      }
    }
  }

  private async check(w: Withdrawal): Promise<void> {
    // Read the count first: if it shows the nonce as mined, a receipt read afterwards should exist.
    const minedCount = await this.chain.transactionCount("latest");
    let attempts = await this.withdrawals.attempts(w.id);
    let mined = await this.findMined(attempts);

    if (!mined && minedCount > w.nonce!) {
      // The nonce is used but no receipt of ours shows. One RPC read is not proof, so look again.
      for (let i = 1; i < LOOKUPS && !mined; i++) {
        await sleep(200);
        attempts = await this.withdrawals.attempts(w.id);
        mined = await this.findMined(attempts);
      }
      if (!mined) {
        console.error(`monitor ${w.id}: nonce ${w.nonce} is used by an unknown transaction, needs review`);
        await this.withdrawals.setNeedsReview(w.id, this.clock.now());
        return;
      }
    }

    if (mined) {
      // A receipt proves the node got it, even if its reply to the broadcast was lost.
      await this.withdrawals.markSubmitted(w.id, mined.attempt.id, this.clock.now());
      const confirmations = (await this.chain.blockNumber()) - mined.receipt.blockNumber + 1n;
      if (confirmations < BigInt(this.config.confirmations)) return;
      const { succeeded, logs } = mined.receipt;
      if (succeeded && w.token && !movedTokens(logs, w.token, this.chain.address, w.to, w.amount)) {
        // Something may have moved, so it is neither CONFIRMED nor FAILED: a person decides.
        if (!w.needsReview) console.error(`monitor ${w.id}: mined without the expected token Transfer, needs review`);
        await this.withdrawals.setNeedsReview(w.id, this.clock.now());
        return;
      }
      await this.withdrawals.finalize(w.id, mined.attempt.id, mined.receipt.succeeded, this.clock.now());
      return;
    }

    const latest = attempts[attempts.length - 1];
    const age = this.clock.now().getTime() - latest.createdAt.getTime();
    // Only the lowest unmined nonce can be holding the queue up.
    if (w.nonce === minedCount && age >= this.config.stuckAfterMs) {
      try {
        if (await this.replace(w.id)) return;
      } catch (err) {
        // Redis or the node failed mid-bump: the stored transaction must still be sent again below.
        console.error(`monitor ${w.id}: could not replace:`, describe(err));
      }
    }
    // The node may have dropped it, or never received it. Same bytes, so this is harmless.
    await this.sender.broadcast(w.id, latest);
  }

  private async findMined(attempts: Attempt[]): Promise<{ attempt: Attempt; receipt: Receipt } | null> {
    for (const attempt of attempts) {
      const receipt = await this.chain.getReceipt(attempt.hash);
      if (receipt) return { attempt, receipt };
    }
    return null;
  }

  /** Signs the same nonce, recipient and amount with higher fees. */
  private async replace(id: string): Promise<boolean> {
    const replacement = await this.lock.withLock(`wallet:${this.chain.address}`, async () => {
      const w = await this.withdrawals.find(id);
      if (!w || w.nonce === null || (w.status !== "PENDING" && w.status !== "SUBMITTED")) return null;
      const attempts = await this.withdrawals.attempts(id);
      const latest = attempts[attempts.length - 1];
      // Another instance may have replaced it while this one waited for the lock.
      if (this.clock.now().getTime() - latest.createdAt.getTime() < this.config.stuckAfterMs) return null;

      const fees = replacementFees(latest, await this.chain.estimateFees(), this.config.maxFeePerGasWei);
      if (!fees) {
        console.error(`monitor ${id}: stuck, but a higher fee would pass the ceiling`);
        return null;
      }
      // A bump the wallet cannot pay would be rejected; keep re-sending the affordable one instead.
      const request = transactionFor(w);
      if (request.value + latest.gas * fees.maxFeePerGas > (await this.chain.balance())) {
        console.error(`monitor ${id}: stuck, but the wallet cannot pay a higher fee`);
        return null;
      }
      const tx = await this.chain.sign({ ...request, gas: latest.gas, nonce: w.nonce, ...fees });
      const added = await this.withdrawals.addReplacement(
        { withdrawalId: id, hash: tx.hash, rawTx: tx.rawTx, gas: latest.gas, ...fees },
        this.clock.now(),
      );
      if (!added) return null;
      const all = await this.withdrawals.attempts(id);
      return all[all.length - 1];
    });
    if (!replacement) return false;
    await this.sender.broadcast(id, replacement);
    return true;
  }
}
