-- One row per requested withdrawal. Amounts are integers in the smallest unit (wei).
CREATE TABLE withdrawals (
  id              uuid PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  request_hash    text NOT NULL,
  chain_id        integer NOT NULL,
  from_address    text NOT NULL,
  to_address      text NOT NULL,
  -- NULL means native ETH. ERC-20 withdrawals are not implemented yet.
  token_address   text,
  amount          numeric(78, 0) NOT NULL CHECK (amount > 0),
  status          text NOT NULL CHECK (status IN ('PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED')),
  nonce           bigint,
  error_code      text,
  needs_review    boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  -- The guarantee against two withdrawals sharing a nonce, even if the Redis lock expires.
  UNIQUE (chain_id, from_address, nonce)
);

CREATE INDEX withdrawals_open ON withdrawals (from_address, nonce) WHERE status IN ('PENDING', 'SUBMITTED');

-- Every signed transaction for a withdrawal. A fee bump adds a row with the same nonce.
CREATE TABLE tx_attempts (
  id                       bigserial PRIMARY KEY,
  withdrawal_id            uuid NOT NULL REFERENCES withdrawals (id),
  tx_hash                  text NOT NULL UNIQUE,
  raw_tx                   text NOT NULL,
  gas                      numeric(78, 0) NOT NULL,
  max_fee_per_gas          numeric(78, 0) NOT NULL,
  max_priority_fee_per_gas numeric(78, 0) NOT NULL,
  status                   text NOT NULL CHECK (status IN ('SIGNED', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'REPLACED')),
  created_at               timestamptz NOT NULL
);

CREATE INDEX tx_attempts_withdrawal ON tx_attempts (withdrawal_id, id);
