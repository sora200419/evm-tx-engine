# Brief: evm-tx-engine

## Goal
A portfolio project about the failure cases of EVM backends: nonces, transaction lifecycle, idempotency, later indexing.

## Who uses or judges it
Readers of the repository.

## Deadline
2026-12-01 for slices 1 and 2.

## Scope, in order
1. Transaction engine for native ETH (must).
2. ERC-20 withdrawals, against test tokens that misbehave (must).
3. ERC-20 `Transfer` indexer with confirmations and reorg rollback (should).
4. Read-only MCP tools plus a withdrawal draft that needs human approval (only if time).

## Out of scope
DEX, cross-chain, frontend, cloud deployment, mainnet or testnet funds.

## Acceptance criteria (slice 1)
- [x] 50 concurrent withdrawals get nonces 0 to 49 and all confirm.
- [x] One idempotency key creates one transfer, also under concurrent requests.
- [x] A stuck transaction is replaced; the original is `REPLACED`.
- [x] A lost or failed broadcast never produces a second transfer.
- [x] CI is green.
