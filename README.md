# evm-tx-engine

A small hot-wallet withdrawal engine for EVM chains, built to work through the failure cases: concurrent nonces, lost RPC replies, stuck transactions and repeated requests. NestJS, PostgreSQL, Redis (BullMQ), viem. **Local test chain (anvil) only**: it refuses to start on any other chain id.

## Status
Native ETH and ERC-20 withdrawals, and ERC-20 deposits to the hot wallet, work against anvil. `pnpm test` runs 83 tests against real PostgreSQL, Redis and anvil, including 50 concurrent withdrawals, lost broadcast replies, stuck ETH and token transactions that are replaced, tokens that misbehave, Redis being unreachable, and deposits through reorgs made with anvil snapshots. Lost replies and RPC errors are simulated inside the process.

## Design
- `POST /withdrawals` needs an API key and an `Idempotency-Key`. One key is one withdrawal (a unique constraint); reusing it for a different request answers 409.
- A queue job estimates gas, takes a Redis lock on the wallet, assigns the next nonce and stores the **signed** transaction before broadcasting it.
- The Redis lock can expire under a slow holder, so it is not the guarantee: `UNIQUE (chain_id, from_address, nonce)` is.
- If a broadcast reply is lost, the same signed bytes are sent again. A second transfer with a new nonce is never signed for the same withdrawal.
- A monitor confirms transactions after N blocks, and replaces a stuck one (same nonce, both EIP-1559 fees raised by 12.5% or to the market rate). geth by default requires a 10% rise; anvil does not enforce it, so the tests check the numbers themselves.
- `MAX_FEE_PER_GAS_WEI` applies to the first signature and to replacements. Above it, nothing is signed and no nonce is used; the withdrawal waits.
- A transfer that cannot be paid or would revert fails before it gets a nonce.
- With Redis unreachable, `POST` still answers (the row is stored; the sweep is meant to queue it later, which no test has yet checked across a Redis recovery), monitoring continues and shutdown completes.
- Withdrawal status: `PENDING → SUBMITTED → CONFIRMED | FAILED`. Each signed transaction: `SIGNED → SUBMITTED → CONFIRMED | FAILED | REPLACED`.
- A nonce used by a transaction the engine does not know is flagged `needsReview`, not guessed.

## ERC-20 withdrawals
A token transfer is easy to send and easy to get wrong, because tokens do not all behave the same (`contracts/TestTokens.sol` has one of each):

- Only tokens listed in `TOKEN_LIMITS` are accepted, each with its own per-withdrawal limit in the token's smallest unit (decimals differ between tokens, so the ETH limit cannot apply).
- Before signing, the call is simulated. A token that answers `false` is refused; one that returns nothing (as USDT does) is accepted; an address with no code is refused.
- The token balance is checked, counting signed transfers that are not mined yet.
- A successful receipt is not enough. `CONFIRMED` needs a `Transfer` log with this token, sender, recipient and amount; otherwise (a fee-on-transfer token, say) the withdrawal stays `SUBMITTED` with `needsReview`.
- A replacement builds the same `transfer` call as the first signature.
- Only `transfer` from the hot wallet is used: no `approve`, so no allowance is left behind.

## ERC-20 deposits
An indexer records `Transfer` logs of the `TOKEN_LIMITS` tokens to the hot wallet, and must survive reorgs and repeats:

- Each pass scans up to `INDEXER_BATCH_BLOCKS` new blocks and stores every block's hash. A deposit is `PENDING` until `CONFIRMATIONS` deep, then `CONFIRMED`. The amount is what the log says arrived, so a fee-taking token records its net amount. Zero-value transfers are ignored.
- A pass first compares the last scanned block with the chain. If it changed, the indexer walks back to the fork, marks `PENDING` deposits above it `ORPHANED` and scans again. A `CONFIRMED` deposit there is not undone (it may have been credited) but flagged `needsReview`. A reorg deeper than `MAX_REORG_DEPTH` stops the indexer with an error instead.
- A new block must follow the last scanned one, and every log must come from the block that was read. Logs are asked for per block by its hash (EIP-234), so a node without that exact block answers with an error rather than an empty list. A scanned block the node cannot find is treated as unknown (the node may lag), not as a reorg. In all these cases the pass stores nothing and the next one retries.
- One pass is one database transaction under a Postgres advisory lock, so passes at once, a pass that fails after it started writing, or the same blocks scanned again never store a deposit twice. A deposit is keyed by its transaction, token and position among that transaction's transfers of that token to the wallet, so neither a reorg that moves the transaction into another block nor a change to `TOKEN_LIMITS` gives it a second row.
- `GET /deposits?status=PENDING|CONFIRMED|ORPHANED` lists the latest 100 (API key required).
- The tests make reorgs with anvil snapshots (`evm_snapshot` / `evm_revert`) and new blocks.

## Run it
Needs Node 24, pnpm 10 and Docker.

```bash
pnpm install
docker compose up -d --wait   # PostgreSQL, Redis, anvil
pnpm test
```

To run the server: copy `.env.example` to `.env`, set `API_KEY` and a test key from `docker compose logs anvil`, then `pnpm build && pnpm start`.

```bash
curl -X POST http://127.0.0.1:3000/withdrawals \
  -H "x-api-key: $API_KEY" -H "Idempotency-Key: order-1" -H "content-type: application/json" \
  -d '{"to":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","amountWei":"1000000000000000"}'
```

For a token, send `{"to": "0x…", "token": "0x…", "amount": "1000000"}` and list the token in `TOKEN_LIMITS`.

Deposits of the listed tokens to the hot wallet: `curl -H "x-api-key: $API_KEY" "http://127.0.0.1:3000/deposits?status=CONFIRMED"`.

If anvil is restarted, reset the database too (`docker compose down` then `up`): the stored nonces belong to the old chain.

## Known limitations
- Deposits are ERC-20 only, to the hot wallet itself: no native ETH deposits and no per-user deposit addresses. A token added to `TOKEN_LIMITS` later is not looked for in blocks already scanned.
- The node is trusted to return a block's logs: one that has the block but leaves logs out is not detected.
- A token withdrawal or a deposit flagged `needsReview` has no endpoint to resolve it, and a stopped indexer (a reorg deeper than `MAX_REORG_DEPTH`) needs an operator.
- The allowlist is trusted: the engine does not check that a listed contract behaves like a token beyond what is above. Rebasing tokens are not handled.
- Token gas is the estimate plus 20% plus 25,000, tested for an emptied recipient balance; a token whose cost depends on other state could still run out.
- For withdrawals, a reorg deeper than the confirmation count is not handled.
- The private key is an environment variable. Real funds need a KMS, HSM or MPC signer.
- One API key; no per-user accounts, daily limit, approval flow or audit log.
- No cancel endpoint. A stuck transaction at the fee ceiling waits for an operator.
- A withdrawal whose gas estimate fails for any other reason stays `PENDING` and is retried without limit (least recently tried first); nothing flags it.
- The balance check counts other unmined transfers at the fee they were signed with. A fee bump only checks its own cost. If the Redis lock expires mid-allocation, nonces stay unique but two transfers could pass the same balance check.
