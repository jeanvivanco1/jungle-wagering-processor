CREATE TABLE IF NOT EXISTS wallets (
  id UUID PRIMARY KEY,
  player_id UUID NOT NULL,
  currency VARCHAR(3) NOT NULL,
  balance NUMERIC(18, 2) NOT NULL CHECK (balance >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wallets_player_currency UNIQUE (player_id, currency)
);

CREATE TABLE IF NOT EXISTS wager_transactions (
  id UUID PRIMARY KEY,
  provider_id VARCHAR(120) NOT NULL,
  external_transaction_id VARCHAR(200) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL UNIQUE,
  payload_hash VARCHAR(128) NOT NULL,
  wallet_id UUID NOT NULL REFERENCES wallets(id),
  player_id UUID NOT NULL,
  round_id VARCHAR(200) NOT NULL,
  game_id VARCHAR(200) NOT NULL,
  kind VARCHAR(32) NOT NULL CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
  amount NUMERIC(18, 2) NOT NULL CHECK (amount >= 0),
  currency VARCHAR(3) NOT NULL,
  reference_external_transaction_id VARCHAR(200),
  reference_transaction_id UUID REFERENCES wager_transactions(id),
  status VARCHAR(32) NOT NULL CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
  failure_code VARCHAR(80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  CONSTRAINT uq_wager_tx_provider_ext UNIQUE (provider_id, external_transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_wager_tx_wallet_created ON wager_transactions (wallet_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wager_tx_pending_ref ON wager_transactions (status) WHERE status = 'PENDING_REFERENCE';

CREATE TABLE IF NOT EXISTS wallet_ledger_entries (
  id UUID PRIMARY KEY,
  wallet_id UUID NOT NULL REFERENCES wallets(id),
  transaction_id UUID NOT NULL REFERENCES wager_transactions(id),
  direction VARCHAR(16) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount NUMERIC(18, 2) NOT NULL CHECK (amount >= 0),
  currency VARCHAR(3) NOT NULL,
  balance_before NUMERIC(18, 2) NOT NULL CHECK (balance_before >= 0),
  balance_after NUMERIC(18, 2) NOT NULL CHECK (balance_after >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_ledger_tx_wallet UNIQUE (transaction_id, wallet_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_wallet_created ON wallet_ledger_entries (wallet_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION prevent_ledger_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'wallet_ledger_entries is immutable';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_no_update ON wallet_ledger_entries;
CREATE TRIGGER trg_ledger_no_update
  BEFORE UPDATE OR DELETE ON wallet_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

CREATE TABLE IF NOT EXISTS inbox_messages (
  message_id VARCHAR(200) NOT NULL,
  consumer_name VARCHAR(120) NOT NULL,
  payload_hash VARCHAR(128) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  PRIMARY KEY (consumer_name, message_id)
);

CREATE TABLE IF NOT EXISTS outbox_messages (
  id UUID PRIMARY KEY,
  aggregate_id VARCHAR(200) NOT NULL,
  event_type VARCHAR(120) NOT NULL,
  payload JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_messages (next_attempt_at) WHERE published_at IS NULL;
