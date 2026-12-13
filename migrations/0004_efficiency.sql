-- Informational dashboard snapshot; authoritative sync state stays unchanged.
CREATE TABLE dashboard_snapshot (
  id INTEGER PRIMARY KEY CHECK(id=1),
  computed_at INTEGER NOT NULL,
  accounts_json TEXT NOT NULL
);
ALTER TABLE accounts ADD COLUMN notification_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN watch_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN watch_address TEXT;
ALTER TABLE accounts ADD COLUMN watch_retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN watch_error TEXT;
CREATE TABLE calendar_channels (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  resource_id TEXT,
  address TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_channels_account ON calendar_channels(account_id,expires_at);
