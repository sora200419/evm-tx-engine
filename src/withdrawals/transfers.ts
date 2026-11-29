// What a withdrawal looks like on-chain. The first signature and every replacement build the
// transaction here, so a replacement can never turn a token withdrawal into an ETH transfer.
import { encodeFunctionData, erc20Abi, Hex, Log, parseEventLogs } from "viem";

import { TransferRequest } from "../chain";
import { Withdrawal } from "./repository";

export function transactionFor(w: Pick<Withdrawal, "to" | "amount" | "token">): TransferRequest {
  if (!w.token) return { to: w.to, value: w.amount };
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [w.to, w.amount] });
  return { to: w.token, value: 0n, data };
}

/**
 * Whether the mined transaction logged exactly this token movement. A successful receipt alone does
 * not show that: some tokens return false instead of reverting, others take a fee.
 */
export function movedTokens(logs: Log[], token: Hex, from: Hex, to: Hex, amount: bigint): boolean {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs }).some(
    (log) =>
      log.address.toLowerCase() === token.toLowerCase() &&
      log.args.from === from &&
      log.args.to === to &&
      log.args.value === amount,
  );
}
