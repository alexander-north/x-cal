-- A cursor makes a privacy change durable before any background work runs.
ALTER TABLE accounts ADD COLUMN privacy_cursor TEXT;
ALTER TABLE sync_repairs ADD COLUMN privacy_job INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_privacy_jobs ON sync_repairs(target_account_id) WHERE privacy_job=1;
CREATE INDEX idx_privacy_page ON copies(target_account_id,coalesce(applied_end,0),id);
ALTER TABLE sync_log ADD COLUMN activity TEXT;
ALTER TABLE sync_control ADD COLUMN verify_pending INTEGER NOT NULL DEFAULT 0;
CREATE TABLE verification (
  id INTEGER PRIMARY KEY CHECK(id=1),
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  state TEXT,
  report TEXT,
  error TEXT
);
CREATE TABLE alert_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  since INTEGER NOT NULL,
  notified INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0
);
-- Recheck retained copies missed by the old desired-only privacy filter.
UPDATE accounts SET privacy_cursor='{}' WHERE privacy_mode=1;
