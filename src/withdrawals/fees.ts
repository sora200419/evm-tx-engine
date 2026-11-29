import { Fees } from "../chain";

/** geth by default requires both fees to rise by 10% to replace (anvil does not enforce it); 12.5% leaves margin. */
const bump = (value: bigint): bigint => value + value / 8n + 1n;
const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** Fees for a replacement, or null if they would pass the configured ceiling. */
export function replacementFees(previous: Fees, market: Fees, ceiling: bigint): Fees | null {
  const maxPriorityFeePerGas = larger(bump(previous.maxPriorityFeePerGas), market.maxPriorityFeePerGas);
  const maxFeePerGas = larger(larger(bump(previous.maxFeePerGas), market.maxFeePerGas), maxPriorityFeePerGas);
  return maxFeePerGas > ceiling ? null : { maxFeePerGas, maxPriorityFeePerGas };
}
