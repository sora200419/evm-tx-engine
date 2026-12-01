-- A deposit's position is counted among its transaction's Transfers of the same token to the wallet, so
-- the key no longer depends on which tokens are allowlisted: listing another token cannot renumber
-- transfers already stored and give one of them a second row.
ALTER TABLE deposits DROP CONSTRAINT deposits_chain_id_to_address_tx_hash_transfer_index_key;
ALTER TABLE deposits ADD CONSTRAINT deposits_one_per_transfer UNIQUE (chain_id, to_address, tx_hash, token_address, transfer_index);
