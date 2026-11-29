# Data model: evm-tx-engine

Schema: `migrations/*.sql` (the only source of truth for columns).

## Entities
| Entity | What it is |
| --- | --- |
| Withdrawal | One requested transfer from the hot wallet |
| Tx attempt | One signed transaction for a withdrawal; fee bumps add more with the same nonce |

## Invariants
- One idempotency key, one withdrawal.
- One (chain, wallet, nonce), one withdrawal.
- A nonce, once assigned, never changes, and its signed bytes are stored in the same database transaction.
- At most one attempt of a withdrawal ends `CONFIRMED` or `FAILED`; the others end `REPLACED`.
- A withdrawal that fails before signing has no nonce.
- `CONFIRMED` and `FAILED` are final.
- Amounts are integers in the smallest unit, wei or the token's own (`numeric(78,0)`, `bigint` in code). `token_address` is NULL for ETH.
- A token withdrawal is `CONFIRMED` only with a `Transfer` log matching token, sender, recipient and amount.
