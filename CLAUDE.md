# evm-tx-engine

## Mode
Personal portfolio work. Workflow: `~/.claude/skills/new-project/SOP.md`. Scope: `docs/BRIEF.md`. Data: `docs/DATA_MODEL.md`. Threats: `docs/SECURITY.md`. Current slice: `PLAN.md`.
Keep it simple: the most direct code that works.

## Stack
NestJS 11, TypeScript 5.9 (ts-jest does not support 7), PostgreSQL 17 (`pg`, plain SQL), Redis 7, BullMQ 5 with ioredis 5.11.1 (the version BullMQ pins), viem 2, anvil (Foundry v1.10.1). Node 24.10, pnpm 10.10.

## Common Commands
- Install: `pnpm install`
- Services: `docker compose up -d --wait`
- Typecheck: `pnpm typecheck`
- Test: `pnpm test`
- Build: `pnpm build`
- Start: `pnpm start` (reads `.env`)

## Environments
Local and CI only. Chain id 31337; the service refuses any other. No hosting.

## Red Lines
- Never sign a second nonce for one withdrawal. Store signed bytes before broadcasting.
- Never point this at a real network or commit a key.
- Changes to signing, nonces or money need tests for concurrency, lost replies and replacement, then `harness-review`.
- README states only what a test has verified.

# Mishaps and Prevention Rules
- **[2026-11-29] Gas for contract calls covers state that changes before mining**: When setting a gas limit from an estimate for a contract call, test the state change between signing and mining that makes it dearer (such as a recipient balance emptied to zero) with the transactions' order asserted. (F-004)
