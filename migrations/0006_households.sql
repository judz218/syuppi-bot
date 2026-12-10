CREATE TABLE household_groups (
  channel_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  PRIMARY KEY (channel_id, group_id)
) STRICT;

CREATE TABLE household_members (
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  PRIMARY KEY (channel_id, user_id),
  FOREIGN KEY (channel_id, group_id) REFERENCES household_groups (channel_id, group_id)
) STRICT;

CREATE INDEX household_members_by_group ON household_members (channel_id, group_id, user_id);

CREATE TABLE household_versions (
  channel_id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE household_requests (
  channel_id TEXT NOT NULL,
  requester TEXT NOT NULL,
  recipient TEXT NOT NULL,
  request_message_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (requester <> recipient),
  PRIMARY KEY (channel_id, requester, recipient)
) STRICT;

CREATE INDEX household_requests_inbox ON household_requests (channel_id, recipient, expires_at);

CREATE TABLE household_commands (
  message_id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  target_id TEXT,
  posted_at INTEGER NOT NULL,
  processed_token TEXT
) STRICT;

CREATE INDEX household_commands_pending ON household_commands (channel_id, length(message_id), message_id)
  WHERE processed_token IS NULL;

CREATE INDEX expenses_household_report_dates ON expenses (channel_id, expense_date, user_id)
  WHERE deleted_at IS NULL;

CREATE TABLE household_report_scan (
  channel_id TEXT PRIMARY KEY NOT NULL,
  month TEXT NOT NULL,
  next_scan_at INTEGER NOT NULL
) STRICT;

CREATE TABLE household_ai_calls (
  call_id TEXT PRIMARY KEY NOT NULL,
  utc_day TEXT NOT NULL,
  members TEXT NOT NULL
) STRICT;

CREATE INDEX household_ai_calls_day ON household_ai_calls (utc_day);

ALTER TABLE expense_questions ADD COLUMN household_members TEXT;
UPDATE expense_questions SET household_members = json_array(user_id)
  WHERE state IN ('ready', 'sending') AND answer IS NOT NULL;
ALTER TABLE discord_notifications ADD COLUMN household_members TEXT;
CREATE INDEX discord_household_notice_history
  ON discord_notifications (channel_id, kind, month)
  WHERE kind IN ('monthly', 'overage');
