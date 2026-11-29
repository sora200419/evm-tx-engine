import { replacementFees } from "../src/withdrawals/fees";

describe("replacementFees", () => {
  const previous = { maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n };
  const quiet = { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };

  it("raises both fees by more than 10% even when the market is cheaper", () => {
    expect(replacementFees(previous, quiet, 10_000n)).toEqual({ maxFeePerGas: 1126n, maxPriorityFeePerGas: 113n });
  });

  it("follows the market when it is higher", () => {
    expect(replacementFees(previous, { maxFeePerGas: 5000n, maxPriorityFeePerGas: 400n }, 10_000n)).toEqual({
      maxFeePerGas: 5000n,
      maxPriorityFeePerGas: 400n,
    });
  });

  it("gives nothing past the ceiling", () => {
    expect(replacementFees(previous, quiet, 1125n)).toBeNull();
    expect(replacementFees(previous, quiet, 1126n)).not.toBeNull();
  });
});
