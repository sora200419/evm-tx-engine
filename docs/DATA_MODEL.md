# Data model: evm-tx-engine

Schema: `migrations/*.sql` (the only source of truth for columns).

## Entities
| Entity | What it is |
| --- | --- |
| Withdrawal | One requested transfer from the hot wallet |
| Tx attempt | One signed transaction for a withdrawal; fee bumps add more with the same nonce |
| Deposit | One ERC-20 `Transfer` of an allowlisted token to the hot wallet |
| Indexed block | Number, hash and parent hash of a block the deposit indexer has scanned |
| Index cursor | The last block scanned for a wallet |

## Invariants
- One idempotency key, one withdrawal.
- One (chain, wallet, nonce), one withdrawal.
- A nonce, once assigned, never changes, and its signed bytes are stored in the same database transaction.
- At most one attempt of a withdrawal ends `CONFIRMED` or `FAILED`; the others end `REPLACED`.
- A withdrawal that fails before signing has no nonce.
- `CONFIRMED` and `FAILED` are final.
- Amounts are integers in the smallest unit, wei or the token's own (`numeric(78,0)`, `bigint` in code). `token_address` is NULL for ETH.
- A token withdrawal is `CONFIRMED` only with a `Transfer` log matching token, sender, recipient and amount.
- One deposit per (chain, wallet, transaction, token, position among that transaction's Transfers of that token to the wallet); neither a reorg that moves the transaction into another block nor a change to `TOKEN_LIMITS` gives it a second row.
- Deposit status: `PENDING → CONFIRMED`, or `PENDING → ORPHANED` when a reorg removes its block (and back to `PENDING` if the transaction is mined again).
- A `CONFIRMED` deposit is never undone automatically: if a reorg removes it, it is flagged `needs_review`.
- Every indexed block below the cursor is on the chain the last pass checked; the cursor, blocks and deposits of one pass are written in one transaction.
