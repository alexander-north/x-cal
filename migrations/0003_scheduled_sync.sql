-- Additive scheduling state. Old mappings, credentials and cursors are retained.
ALTER TABLE accounts ADD COLUMN target_retry INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN target_error TEXT;
ALTER TABLE accounts ADD COLUMN listing_size INTEGER NOT NULL DEFAULT 250;
ALTER TABLE accounts ADD COLUMN force_scan INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN next_poll INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN covered_until INTEGER;
ALTER TABLE accounts ADD COLUMN backfill_cursor TEXT;
ALTER TABLE accounts ADD COLUMN backfill_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN start_ms INTEGER;
ALTER TABLE events ADD COLUMN end_ms INTEGER;
ALTER TABLE copies ADD COLUMN needs_repair INTEGER NOT NULL DEFAULT 1;
ALTER TABLE copies ADD COLUMN applied_json TEXT;
ALTER TABLE copies ADD COLUMN applied_start INTEGER;
ALTER TABLE copies ADD COLUMN applied_end INTEGER;
ALTER TABLE sync_repairs ADD COLUMN revision TEXT;
ALTER TABLE sync_repairs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sync_repairs ADD COLUMN deadline INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sync_repairs ADD COLUMN impact_start INTEGER;
ALTER TABLE sync_repairs ADD COLUMN promote_at INTEGER;
ALTER TABLE sync_repairs ADD COLUMN recovery INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_events_window ON events(end_ms,id,start_ms);
CREATE INDEX idx_events_source_window ON events(source_account_id,end_ms,id,start_ms);
CREATE INDEX idx_copies_window ON copies(target_account_id,applied_end,applied_start);
CREATE INDEX idx_repairs_priority_due ON sync_repairs(priority,next_attempt,deadline);
CREATE INDEX idx_repairs_target_due ON sync_repairs(target_account_id,priority,next_attempt,deadline);
CREATE INDEX idx_repairs_deadline ON sync_repairs(deadline);
CREATE INDEX idx_repairs_promotion ON sync_repairs(promote_at) WHERE promote_at IS NOT NULL;
CREATE INDEX idx_orphans_due ON orphan_copies(next_attempt,google_event_id);
CREATE INDEX idx_orphans_source ON orphan_copies(target_account_id,source_account_id,source_event_id);
CREATE TABLE sync_jobs (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  next_run INTEGER NOT NULL DEFAULT 0,
  state TEXT,
  completed_at INTEGER,
  covered_from INTEGER,
  covered_until INTEGER,
  last_error TEXT,
  PRIMARY KEY(account_id,kind)
);
CREATE INDEX idx_jobs_due ON sync_jobs(next_run);
CREATE TABLE scan_pages (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  page INTEGER NOT NULL,
  identities TEXT NOT NULL,
  PRIMARY KEY(account_id,generation,page)
);
CREATE TABLE sync_control (
  id INTEGER PRIMARY KEY CHECK(id=1),
  engine_version INTEGER NOT NULL DEFAULT 2,
  mode TEXT NOT NULL DEFAULT 'paused' CHECK(mode IN ('active','preparing','paused')),
  backfill_cursor TEXT,
  backfill_done INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  summary_at INTEGER,
  summary_dirty INTEGER NOT NULL DEFAULT 1,
  usage_day TEXT,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0
);
INSERT INTO sync_control(id) VALUES(1);
