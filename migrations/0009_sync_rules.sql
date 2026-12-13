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
