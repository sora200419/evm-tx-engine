# Plan: current slice

## Slice 1: transaction engine (native ETH)
- [x] Scaffold, docker compose, CI file
- [x] API, idempotency, queue, nonce lock, signing, monitor, replacement
- [x] Typecheck, build, fee unit tests
- [x] Integration tests run (Docker daemon in WSL: `sudo service docker start`)
- [x] Each guard removed, its test seen failing, restored
- [x] Built server: stopped with SIGTERM, also with Redis unreachable at start and mid-run
- [x] First `harness-review`: findings fixed
- [x] Second review: fee bump failure no longer skips the re-send; mid-run Redis loss covered by a test
- [x] Third review: PASS
- [x] Public repo `sora200419/evm-tx-engine` pushed; CI green on f1ff557 (37 tests)
- [x] README "Status" states what was verified

## Slice 2: ERC-20 withdrawals
- [x] Test tokens (standard, no return value, returns false, takes a fee), compiled by `scripts/compile-tokens.sh`
- [x] Allowlist with per-token limits, simulation, token balance, Transfer log check, replacement
- [x] First `harness-review` of this slice: gas margin too small for an emptied recipient; six guards had no test (both fixed)
- [x] 55 guard-removal mutations, each caught by a test
- [x] Re-review: PASS
- [x] Pushed; CI green on 21b5e8d (63 tests)

## Slice 3: ERC-20 deposit indexer
Not started.
