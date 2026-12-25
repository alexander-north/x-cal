-- The hourly audits and target backfills read only events that block time, but
-- this index also held every other upcoming event. A calendar with thousands of
-- those used up the daily read allowance and paused syncing until it reset.
-- The name is unchanged, so deployed and rolled-back Workers keep working.
DROP INDEX idx_events_window;
CREATE INDEX idx_events_window ON events(end_ms,id,start_ms) WHERE desired=1;
