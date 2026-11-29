// Turns an accepted withdrawal into a signed transaction with its own nonce, then broadcasts it.
// The signed bytes are stored before broadcasting, so a lost reply is resolved by sending the
// same bytes again, never by signing a second transfer with another nonce.
import { Inject, Injectable } from "@nestjs/common";

import { Chain, permanentEstimateError } from "../chain";
import { CLOCK, Clock, describe } from "../common";
import { CONFIG, Config } from "../config";
import { WalletLock } from "../wallet-lock";
import { Attempt, Withdrawal, Withdrawals } from "./repository";
import { transactionFor } from "./transfers";

/** Unused gas is not charged; it only has to be affordable. */
const TOKEN_GAS_HEADROOM = 25_000n;

@Injectable()
export class Sender {
  constructor(
    private readonly chain: Chain,
    private readonly withdrawals: Withdrawals,
    private readonly lock: WalletLock,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Safe to run any number of times for one id. Throws when the job should be retried. */
  async process(id: string): Promise<void> {
    const found = await this.withdrawals.find(id);
    if (!found || found.status !== "PENDING" || found.nonce !== null) return;
    // Accepted under another hot wallet (the key was changed): never sign it with this one.
    if (found.from !== this.chain.address) return;

    await this.withdrawals.touch(id, this.clock.now());
    // The allowlist or a limit may have changed since the request was accepted.
    const limit = found.token ? this.config.tokenLimits.get(found.token) : this.config.maxWithdrawalWei;
    if (limit === undefined || found.amount > limit) {
      const code = limit === undefined ? "TOKEN_NOT_ALLOWED" : "AMOUNT_OVER_LIMIT";
      await this.withdrawals.failUnsigned(id, code, this.clock.now());
      return;
    }

    const request = transactionFor(found);
    let gas: bigint;
    try {
      gas = await this.chain.estimateGas(request);
      if (found.token) {
        const refused = await this.chain.simulateTokenCall(request);
        if (refused) {
          await this.withdrawals.failUnsigned(id, refused, this.clock.now());
          return;
        }
        // A token transfer can cost more by the time it is mined: if the recipient's balance is
        // emptied meanwhile, writing it costs a new storage slot (about 17,000 gas more).
        gas = (gas * 6n) / 5n + TOKEN_GAS_HEADROOM;
      }
    } catch (err) {
      const permanent = permanentEstimateError(err);
      if (!permanent) throw err;
      await this.withdrawals.failUnsigned(id, permanent, this.clock.now());
      return;
    }
    const fees = await this.chain.estimateFees();
    // Same ceiling as for replacements. Nothing is signed and no nonce is used; retried later.
    if (fees.maxFeePerGas > this.config.maxFeePerGasWei) throw new Error("market fee is above MAX_FEE_PER_GAS_WEI");

    const signed = await this.lock.withLock(`wallet:${this.chain.address}`, () => this.allocate(found, gas, fees));
    if (!signed) return;
    await this.broadcast(id, signed);
  }

  private async allocate(found: Withdrawal, gas: bigint, fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) {
    const from = this.chain.address;
    const current = await this.withdrawals.find(found.id);
    if (!current || current.status !== "PENDING" || current.nonce !== null) return null;

    const [{ blockNumber, mined, balance }, pending, highest] = await Promise.all([
      this.chain.minedState(),
      this.chain.transactionCount("pending"),
      this.withdrawals.highestNonce(from),
    ]);
    // Checked against everything already signed, so a nonce is not handed to an unpayable transfer.
    const request = transactionFor(found);
    const cost = request.value + gas * fees.maxFeePerGas;
    if ((await this.withdrawals.reserved(from, mined)) + cost > balance) {
      await this.withdrawals.failUnsigned(found.id, "INSUFFICIENT_FUNDS", this.clock.now());
      return null;
    }
    if (found.token) {
      const held = await this.chain.tokenBalance(found.token, blockNumber);
      if ((await this.withdrawals.reservedToken(from, found.token, mined)) + found.amount > held) {
        await this.withdrawals.failUnsigned(found.id, "INSUFFICIENT_TOKEN_BALANCE", this.clock.now());
        return null;
      }
    }

    const nonce = Math.max(pending, highest === null ? 0 : highest + 1);
    const tx = await this.chain.sign({ ...request, gas, nonce, ...fees });
    // A duplicate nonce violates the unique constraint and throws: the job is retried.
    const stored = await this.withdrawals.assignNonce(
      nonce,
      { withdrawalId: found.id, hash: tx.hash, rawTx: tx.rawTx, gas, ...fees },
      this.clock.now(),
    );
    if (!stored) return null;
    return (await this.withdrawals.attempts(found.id))[0];
  }

  /** Never throws for a node error: the attempt stays stored and the monitor sends it again. */
  async broadcast(withdrawalId: string, attempt: Attempt): Promise<void> {
    try {
      await this.chain.broadcast(attempt.rawTx);
    } catch (err) {
      const message = describe(err);
      // The node already has these exact bytes.
      if (!/already known|already imported/i.test(err instanceof Error ? err.message : "")) {
        console.error(`broadcast ${attempt.hash}:`, message);
        return;
      }
    }
    await this.withdrawals.markSubmitted(withdrawalId, attempt.id, this.clock.now());
  }
}
