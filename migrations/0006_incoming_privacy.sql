-- Apply after deploying the destination-only rule. Pending creates use it automatically.
-- Revisit retained copies whose source setting previously hid their details.
INSERT INTO sync_repairs
  (id,source_account_id,event_id,target_account_id,action,created_at,updated_at,
   revision,priority,deadline,recovery)
SELECT lower(hex(randomblob(16))),s.id,e.id,t.id,'update',
       strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       e.hash,CASE WHEN e.end_ms<=unixepoch()*1000 THEN 3 ELSE 0 END,
       (unixepoch()+120)*1000,1
FROM accounts s JOIN events e ON e.source_account_id=s.id
JOIN copies c ON c.event_id=e.id JOIN accounts t ON t.id=c.target_account_id
WHERE s.privacy_mode=1 AND t.privacy_mode=0 AND e.desired=1 AND c.remote_state<>'deleted'
ON CONFLICT(event_id,target_account_id) DO UPDATE SET recovery=1;
UPDATE sync_control SET summary_dirty=1 WHERE id=1;
