-- Each change is committed alongside the expense rows. Clearing batch_id
-- acknowledges summary creation only, independently of the reaction lease.
CREATE TABLE expense_changes (
  id INTEGER PRIMARY KEY,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  batch_id TEXT,
  created_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  reaction_due INTEGER,
  reaction_token TEXT,
  reaction_attempts INTEGER NOT NULL DEFAULT 0,
  reaction_error TEXT
) STRICT;

CREATE INDEX expense_changes_batch ON expense_changes(channel_id, batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX expense_changes_backoff ON expense_changes(channel_id, reaction_due) WHERE reaction_error = '429';
CREATE INDEX expense_changes_latest ON expense_changes(message_id, id);
CREATE INDEX expense_changes_due ON expense_changes(channel_id, reaction_due) WHERE reaction_due IS NOT NULL;

-- Recover one idempotent PUT for each still-active legacy registration.
INSERT INTO expense_changes(channel_id, message_id, user_id, created_at, payload, reaction_due)
SELECT n.channel_id, n.message_id, n.user_id, 0, '{}', 0
FROM discord_notifications n
WHERE n.kind = 'registration' AND n.notice_key GLOB 'registration:*'
  AND n.state IN ('pending','retry','sending')
  AND EXISTS (SELECT 1 FROM expenses e WHERE e.message_id = n.message_id AND e.deleted_at IS NULL)
GROUP BY n.channel_id, n.message_id, n.user_id;

UPDATE discord_notifications SET state = 'skipped', claim_token = NULL, last_error = 'legacy_individual_reply'
WHERE kind = 'registration' AND notice_key GLOB 'registration:*' AND state IN ('pending','retry','sending');
