CREATE INDEX discord_messages_recent_review
  ON discord_messages (channel_id, posted_at, checked_at, message_id)
  WHERE had_expenses = 0 AND deleted_at IS NULL;

CREATE INDEX discord_notifications_registration_versions
  ON discord_notifications (message_id, notice_key)
  WHERE kind = 'registration';
