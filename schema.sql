-- Fresh-database schema snapshot. Upgrade existing databases with npm run db:migrate.
-- Versioned migrations are authoritative; never use this file to upgrade an existing DB.

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  token_expiry INTEGER NOT NULL,
  calendar_id TEXT NOT NULL,
  sync_token TEXT,
  added_at INTEGER NOT NULL,
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  mode TEXT NOT NULL DEFAULT 'active',
  scan_state TEXT,
  last_attempt TEXT,
  last_success TEXT,
  last_full_sync TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  source_account_id TEXT NOT NULL REFERENCES accounts(id),
  google_event_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  is_all_day INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'confirmed',
  recurring_event_id TEXT,
  last_updated TEXT NOT NULL,
  hash TEXT NOT NULL,
  source_json TEXT,
  desired INTEGER NOT NULL DEFAULT 1,
  seen_scan TEXT,
  UNIQUE(source_account_id, google_event_id)
);

CREATE TABLE IF NOT EXISTS copies (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  target_account_id TEXT NOT NULL REFERENCES accounts(id),
  google_event_id TEXT NOT NULL,
  last_synced TEXT NOT NULL,
  applied_hash TEXT NOT NULL DEFAULT '',
  verified_at TEXT,
  remote_state TEXT NOT NULL DEFAULT 'present',
  remote_etag TEXT,
  UNIQUE(event_id, target_account_id)
);

CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  account_id TEXT NOT NULL,
  events_found INTEGER NOT NULL DEFAULT 0,
  copies_created INTEGER NOT NULL DEFAULT 0,
  copies_updated INTEGER NOT NULL DEFAULT 0,
  copies_deleted INTEGER NOT NULL DEFAULT 0,
  errors TEXT
);

CREATE TABLE IF NOT EXISTS sync_repairs (
  id TEXT PRIMARY KEY,
  source_account_id TEXT NOT NULL REFERENCES accounts(id),
  event_id TEXT NOT NULL REFERENCES events(id),
  target_account_id TEXT NOT NULL REFERENCES accounts(id),
  action TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt TEXT NOT NULL DEFAULT '',
  lookup_page_token TEXT,
  UNIQUE(event_id, target_account_id)
);

CREATE TABLE IF NOT EXISTS sync_lock (
  name TEXT PRIMARY KEY,
  owner TEXT,
  locked_until INTEGER NOT NULL DEFAULT 0
);

-- Keep sync_log from growing unbounded
CREATE TRIGGER IF NOT EXISTS trim_sync_log
AFTER INSERT ON sync_log
BEGIN
  DELETE FROM sync_log WHERE id < (SELECT MAX(id) - 500 FROM sync_log);
END;

CREATE INDEX IF NOT EXISTS idx_events_source ON events(source_account_id);
CREATE INDEX IF NOT EXISTS idx_copies_event ON copies(event_id);
CREATE INDEX IF NOT EXISTS idx_copies_target ON copies(target_account_id);
CREATE INDEX IF NOT EXISTS idx_sync_log_ts ON sync_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_sync_repairs_source ON sync_repairs(source_account_id);
CREATE INDEX IF NOT EXISTS idx_sync_repairs_event ON sync_repairs(event_id);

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
CREATE INDEX idx_events_window ON events(end_ms,id,start_ms) WHERE desired=1;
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

ALTER TABLE accounts ADD COLUMN privacy_mode INTEGER NOT NULL DEFAULT 0 CHECK (privacy_mode IN (0, 1));
-- This database contains one existing workspace. No login is implied by a
-- Calendar connection, and no issuer subject is enrolled by this migration.
CREATE TABLE xcal_users (
  id TEXT PRIMARY KEY NOT NULL CHECK (id = 'primary')
);
INSERT INTO xcal_users (id) VALUES ('primary');

CREATE TABLE login_identities (
  issuer TEXT NOT NULL CHECK (length(issuer) > 0),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  user_id TEXT NOT NULL REFERENCES xcal_users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'restricted')),
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  -- Require a fresh sign-in after re-enrollment, even within the same second.
  valid_from INTEGER NOT NULL DEFAULT (unixepoch() + 1),
  PRIMARY KEY (issuer, subject),
  CHECK ((role = 'owner' AND account_id IS NULL)
      OR (role = 'restricted' AND account_id IS NOT NULL))
);
CREATE INDEX login_identities_account ON login_identities(account_id);

CREATE TRIGGER login_identities_immutable BEFORE UPDATE ON login_identities
BEGIN
  SELECT RAISE(ABORT, 'Revoke and enroll again to change login permissions');
END;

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

-- Unspecified directions inherit the destination's existing incoming privacy.
-- No provider work or calendar changes are scheduled by this migration.
ALTER TABLE sync_control ADD COLUMN rules_version INTEGER NOT NULL DEFAULT 0;
CREATE TABLE sync_rules (
  source_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('details','busy','off')),
  delete_history INTEGER NOT NULL DEFAULT 0 CHECK (delete_history IN (0,1) AND (delete_history=0 OR mode='off')),
  PRIMARY KEY (source_id,target_id),
  CHECK (source_id<>target_id)
);
CREATE INDEX idx_rules_target ON sync_rules(target_id,source_id);

-- Compile changes inside the same transaction, including cascading account
-- removals. The minute scheduler already reads this singleton under its lease.
ALTER TABLE sync_control ADD COLUMN rule_rows TEXT NOT NULL DEFAULT '[]';
CREATE VIEW current_rules AS
  SELECT json_group_array(json_object('source_id',source_id,'target_id',target_id,
    'mode',mode,'delete_history',delete_history)) AS rule_rows FROM sync_rules;
CREATE TRIGGER rules_after_insert AFTER INSERT ON sync_rules BEGIN
  UPDATE sync_control SET rule_rows=(SELECT rule_rows FROM current_rules) WHERE id=1;
END;
CREATE TRIGGER rules_after_update AFTER UPDATE ON sync_rules BEGIN
  UPDATE sync_control SET rule_rows=(SELECT rule_rows FROM current_rules) WHERE id=1;
END;
CREATE TRIGGER rules_after_delete AFTER DELETE ON sync_rules BEGIN
  UPDATE sync_control SET rule_rows=(SELECT rule_rows FROM current_rules) WHERE id=1;
END;

-- Progress of the one-time search for private originals copied with titles.
ALTER TABLE accounts ADD COLUMN private_scan TEXT;
