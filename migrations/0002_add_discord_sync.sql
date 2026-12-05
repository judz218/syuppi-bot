CREATE TABLE discord_messages (
  message_id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  posted_at INTEGER NOT NULL,
  revision TEXT,
  had_expenses INTEGER NOT NULL CHECK (had_expenses IN (0, 1)),
  checked_at INTEGER NOT NULL,
  deleted_at TEXT
) STRICT;

INSERT INTO discord_messages (
  message_id, channel_id, user_id, posted_at, had_expenses, checked_at, deleted_at
)
SELECT message_id, channel_id, user_id, CAST(strftime('%s', posted_at) AS INTEGER) * 1000,
  1, 0, CASE WHEN count(*) = count(deleted_at) THEN max(deleted_at) END
FROM expenses GROUP BY message_id;

CREATE INDEX discord_messages_to_review
  ON discord_messages (channel_id, had_expenses, checked_at, message_id)
  WHERE deleted_at IS NULL;

CREATE TABLE discord_sync (
  channel_id TEXT PRIMARY KEY NOT NULL,
  last_message_id TEXT,
  sweep_high_id TEXT,
  sweep_before_id TEXT,
  retry_not_before INTEGER NOT NULL DEFAULT 0
) STRICT;
