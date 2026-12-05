ALTER TABLE discord_sync ADD COLUMN notification_since INTEGER;

CREATE TABLE discord_notifications (
  notice_key TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('registration', 'overage', 'monthly', 'overage_check')),
  message_id TEXT,
  month TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'retry', 'sent', 'failed', 'skipped')),
  available_at INTEGER NOT NULL,
  claim_token TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER,
  discord_message_id TEXT,
  last_error TEXT
) STRICT;

CREATE INDEX discord_notifications_due
  ON discord_notifications (channel_id, available_at, notice_key)
  WHERE state IN ('pending', 'retry', 'sending');

CREATE INDEX expenses_active_by_recipient
  ON expenses (channel_id, user_id, expense_date) WHERE deleted_at IS NULL;
