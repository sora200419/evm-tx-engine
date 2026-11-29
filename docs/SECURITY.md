# Security: evm-tx-engine

Local test chain only. No real funds.

## Assets
The hot wallet's key and balance; the record of what has been sent.

## Roles
| Role | Can | Cannot |
| --- | --- | --- |
| Holder of the API key | Request and read any withdrawal, up to the per-withdrawal limit | Choose nonce or fees; read the private key |
| Anyone else on the machine | `GET /health` | Anything under `/withdrawals` |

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
