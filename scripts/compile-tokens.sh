#!/usr/bin/env bash
# Compiles contracts/TestTokens.sol with the pinned Foundry image and solc, and writes
# test/fixtures/tokens.json. Run it after changing the contracts and commit the result.
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE=ghcr.io/foundry-rs/foundry:v1.10.1
mkdir -p test/fixtures
# Written aside first: a failed compile must not leave an empty fixture.
out=$(mktemp)
timeout 300 docker run --rm -v "$PWD/contracts:/contracts:ro" --entrypoint sh "$IMAGE" -c '
  set -e
  mkdir -p /tmp/p/src && cp /contracts/TestTokens.sol /tmp/p/src/ && cd /tmp/p
  forge build --use 0.8.28 >&2
  for name in StandardToken NoReturnToken FalseToken FeeToken; do
    printf "%s\t" "$name"
    tr -d "\n" < out/TestTokens.sol/$name.json
    printf "\n"
  done
' | node -e '
  const tokens = {};
  for (const line of require("fs").readFileSync(0, "utf8").trim().split("\n")) {
    const tab = line.indexOf("\t");
    const { abi, bytecode } = JSON.parse(line.slice(tab + 1));
    tokens[line.slice(0, tab)] = { abi, bytecode: bytecode.object };
  }
  process.stdout.write(JSON.stringify(tokens, null, 1) + "\n");
' > "$out"
chmod 644 "$out"
mv "$out" test/fixtures/tokens.json
echo "wrote test/fixtures/tokens.json"
