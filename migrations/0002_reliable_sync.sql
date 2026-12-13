-- Additive upgrade: preserve credentials, event identities and remote mappings.
ALTER TABLE accounts ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'UTC';
ALTER TABLE accounts ADD COLUMN mode TEXT NOT NULL DEFAULT 'active';
ALTER TABLE accounts ADD COLUMN scan_state TEXT;
ALTER TABLE accounts ADD COLUMN last_attempt TEXT;
ALTER TABLE accounts ADD COLUMN last_success TEXT;
ALTER TABLE accounts ADD COLUMN last_full_sync TEXT;
ALTER TABLE accounts ADD COLUMN last_error TEXT;
ALTER TABLE events ADD COLUMN source_json TEXT;
ALTER TABLE events ADD COLUMN desired INTEGER NOT NULL DEFAULT 1;
ALTER TABLE events ADD COLUMN seen_scan TEXT;
ALTER TABLE copies ADD COLUMN applied_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE copies ADD COLUMN verified_at TEXT;
ALTER TABLE copies ADD COLUMN remote_state TEXT NOT NULL DEFAULT 'present';
ALTER TABLE copies ADD COLUMN remote_etag TEXT;
ALTER TABLE sync_repairs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sync_repairs ADD COLUMN next_attempt TEXT NOT NULL DEFAULT '';
ALTER TABLE sync_repairs ADD COLUMN lookup_page_token TEXT;

-- A failing guard aborts the entire D1 batch before any stale owner's writes.
CREATE TABLE sync_fence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  valid INTEGER NOT NULL CHECK (valid = 1)
);
CREATE TABLE orphan_copies (
  target_account_id TEXT NOT NULL REFERENCES accounts(id),
  google_event_id TEXT NOT NULL,
  source_account_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  next_attempt TEXT NOT NULL DEFAULT '',
  last_error TEXT,
  PRIMARY KEY (target_account_id, google_event_id)
);
CREATE INDEX idx_repairs_due ON sync_repairs(next_attempt, updated_at);
CREATE INDEX idx_copies_verify ON copies(verified_at);
CREATE INDEX idx_copies_remote ON copies(target_account_id, google_event_id);

-- Rebuild authoritative source state before acting on legacy repair intentions.
UPDATE accounts SET sync_token = NULL;
