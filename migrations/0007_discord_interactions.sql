ALTER TABLE household_commands ADD COLUMN interaction INTEGER NOT NULL DEFAULT 0;

DROP INDEX household_commands_pending;
CREATE INDEX household_commands_pending ON household_commands (channel_id, length(message_id), message_id)
  WHERE processed_token IS NULL AND interaction = 0;

CREATE TABLE discord_interaction_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX discord_interaction_expiration ON discord_interaction_receipts (expires_at);

CREATE TABLE discord_sync_gate (
  channel_id TEXT PRIMARY KEY NOT NULL,
  owner TEXT,
  lease_until INTEGER NOT NULL,
  manual_after INTEGER NOT NULL
) STRICT;
