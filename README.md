# evm-tx-engine

A small hot-wallet withdrawal engine for EVM chains, built to work through the failure cases: concurrent nonces, lost RPC replies, stuck transactions and repeated requests. NestJS, PostgreSQL, Redis (BullMQ), viem. **Local test chain (anvil) only**: it refuses to start on any other chain id.

## Status
Native ETH and ERC-20 withdrawals work against anvil. `pnpm test` runs 63 tests against real PostgreSQL, Redis and anvil, including 50 concurrent withdrawals, lost broadcast replies, stuck ETH and token transactions that are replaced, tokens that misbehave, and Redis being unreachable. Lost replies and RPC errors are simulated inside the process. No deposit indexer yet.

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

If anvil is restarted, reset the database too (`docker compose down` then `up`): the stored nonces belong to the old chain.

## Known limitations
- No deposit indexer yet.
- A token withdrawal flagged `needsReview` has no endpoint to resolve it.
- The allowlist is trusted: the engine does not check that a listed contract behaves like a token beyond what is above. Rebasing tokens are not handled.
- Token gas is the estimate plus 20% plus 25,000, tested for an emptied recipient balance; a token whose cost depends on other state could still run out.
- A reorg deeper than the confirmation count is not handled.
- The private key is an environment variable. Real funds need a KMS, HSM or MPC signer.
- One API key; no per-user accounts, daily limit, approval flow or audit log.
- No cancel endpoint. A stuck transaction at the fee ceiling waits for an operator.
- A withdrawal whose gas estimate fails for any other reason stays `PENDING` and is retried without limit (least recently tried first); nothing flags it.
- The balance check counts other unmined transfers at the fee they were signed with. A fee bump only checks its own cost. If the Redis lock expires mid-allocation, nonces stay unique but two transfers could pass the same balance check.
