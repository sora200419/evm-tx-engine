-- ERC-20 deposits to the hot wallet, found by scanning Transfer logs.

-- Hash of every block already scanned, so a later pass can see that the chain changed under it (a reorg).
CREATE TABLE indexed_blocks (
  chain_id       integer NOT NULL,
  wallet_address text NOT NULL,
  number         bigint NOT NULL,
  hash           text NOT NULL,
  parent_hash    text NOT NULL,
  PRIMARY KEY (chain_id, wallet_address, number)
);

-- The last block scanned for a wallet.
CREATE TABLE index_cursors (
  chain_id       integer NOT NULL,
  wallet_address text NOT NULL,
  last_block     bigint NOT NULL,
  PRIMARY KEY (chain_id, wallet_address)
);

CREATE TABLE deposits (
  id             bigserial PRIMARY KEY,
  chain_id       integer NOT NULL,
  token_address  text NOT NULL,
  from_address   text NOT NULL,
  to_address     text NOT NULL,
  amount         numeric(78, 0) NOT NULL CHECK (amount > 0),
  tx_hash        text NOT NULL,
  -- Position among this transaction's Transfer logs of the same token to the wallet (key: 003_deposit_key.sql).
  -- Unlike the log index it stays the same when a reorg puts the transaction into another block.
  transfer_index integer NOT NULL,
  block_number   bigint NOT NULL,
  block_hash     text NOT NULL,
  log_index      integer NOT NULL,
  status         text NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'ORPHANED')),
  needs_review   boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL,
  updated_at     timestamptz NOT NULL,
  UNIQUE (chain_id, to_address, tx_hash, transfer_index)
);

CREATE INDEX deposits_by_block ON deposits (chain_id, to_address, block_number);
