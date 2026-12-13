-- x-cal D1 schema

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  token_expiry INTEGER NOT NULL,
  calendar_id TEXT NOT NULL,
  sync_token TEXT,
  added_at INTEGER NOT NULL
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
  UNIQUE(source_account_id, google_event_id)
);

CREATE TABLE IF NOT EXISTS copies (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  target_account_id TEXT NOT NULL REFERENCES accounts(id),
  google_event_id TEXT NOT NULL,
  last_synced TEXT NOT NULL,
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
