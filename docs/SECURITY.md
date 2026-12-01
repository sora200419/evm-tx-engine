# Security: evm-tx-engine

Local test chain only. No real funds.

## Assets
The hot wallet's key and balance; the record of what has been sent.

## Roles
| Role | Can | Cannot |
| --- | --- | --- |
| Holder of the API key | Request and read any withdrawal, up to the per-withdrawal limit; list deposits | Choose nonce or fees; read the private key |
| Anyone else on the machine | `GET /health` | Anything under `/withdrawals` or `/deposits` |

## Threats
| Threat | Defence | Test (`test/*.spec.ts`) |
| --- | --- | --- |
| Paying twice through retries | Unique idempotency key; stored signed bytes are re-sent | 20 racing requests; lost reply; never received |
| Two transfers on one nonce | Redis lock, plus unique constraint | 50 concurrent, with and without the lock |
| Spending more than the wallet holds | Balance minus unmined signed transfers, checked under the lock | insufficient funds, unmined transfers |
| Oversized withdrawal | Per-withdrawal limit (ETH, and one per token), checked again at signing; a token listed twice stops startup | over the limit; the token's own limit; again when signing; listed twice |
| Withdrawing an unknown or fake token | Allowlist; code and return value checked by simulation | allowlist; no code; answers false |
| Recording a token transfer that did not happen | `CONFIRMED` needs the matching `Transfer` log | moved a different amount |
| Tokens sent to their own contract | Rejected | the token's own limit (same test) |
| Spending more tokens than the wallet holds | Token balance minus unmined signed transfers | against the token balance |
| Paying a runaway fee | One ceiling for the first signature and for bumps | ceiling, above and exactly at it |
| Signing for a real network | Startup refuses any chain id but 31337 | refuses to start |
| Burning funds | The zero address is rejected | bad input |
| Signing with a new key what an old wallet accepted | The row's wallet must match | another hot wallet |
| Key or URL in logs | Logs carry error name, first line and the node's reason, URLs removed | error descriptions |
| Crediting a fake deposit (a `Transfer` event from a contract that is not a listed token, or of zero value) | Logs asked only from `TOKEN_LIMITS` addresses to the hot wallet; zero amounts ignored | ignores transfers to other addresses, tokens off the allowlist and zero amounts |
| Crediting a deposit a reorg removed | `CONFIRMED` only `CONFIRMATIONS` deep; reorg found by stored block hashes; a removed `CONFIRMED` deposit is flagged, deeper than `MAX_REORG_DEPTH` stops the indexer | orphans a deposit; flags a CONFIRMED deposit; stops beyond the allowed depth |
| Crediting one deposit twice | One row per (transaction, token, position); one pass per wallet at a time (advisory lock), in one transaction | never stores a deposit twice; one row per transfer when the allowlist changes; a pass that fails after it started writing |
| A lagging or inconsistent RPC answer taken as fact | Logs by block hash; each log's block hash checked; a missing scanned block is unknown, not a reorg | asks by block hash; not from the block it read; cannot find a scanned block; does not follow |
| Redis outage hanging requests or shutdown, or blocking re-sends | Bounded enqueue and close, forced worker close without Redis, re-send even if a bump fails | Redis unreachable; Redis lost while running; one monitor pass |

## Not defended
- One shared API key, no rate limit, no daily limit, no approval flow, no audit log.
- The key lives in an environment variable.
- The node is trusted: a dishonest RPC can lie about receipts and balances.

## External services
| Service | Timeout | On failure |
| --- | --- | --- |
| RPC (viem `http`) | 10 s, 2 retries | Estimate: job retries, then the sweep queues it again. Broadcast: monitor re-sends the stored bytes |
| PostgreSQL | 10 s connect and statement | Request or job fails |
| Redis | 3 s enqueue, 5 s close (forced when not connected), 5 s lock commands | Withdrawal stays `PENDING`; the sweep queues it again |
