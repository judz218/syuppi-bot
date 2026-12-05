CREATE TABLE expense_questions (
  message_id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  posted_at INTEGER NOT NULL,
  question TEXT CHECK (length(question) <= 320),
  answer TEXT CHECK (length(answer) <= 2000),
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'interpreting', 'ready', 'sending', 'sent', 'failed')),
  available_at INTEGER NOT NULL,
  claim_token TEXT,
  reply_attempts INTEGER NOT NULL DEFAULT 0,
  interpretation_issue TEXT,
  delivery_issue TEXT,
  discord_message_id TEXT
) STRICT;

CREATE INDEX expense_questions_due
  ON expense_questions (channel_id, available_at, message_id)
  WHERE state IN ('queued', 'interpreting', 'ready', 'sending');

CREATE TABLE expense_ai_usage (
  utc_day TEXT PRIMARY KEY NOT NULL,
  calls INTEGER NOT NULL CHECK (calls >= 0),
  quota_exceeded INTEGER NOT NULL DEFAULT 0 CHECK (quota_exceeded IN (0, 1))
) STRICT;
