const activeLines = `
  SELECT line_number, expense_date, item, category, amount
  FROM expenses WHERE message_id = ?1 AND deleted_at IS NULL
`;

const affectedMonths = `
  SELECT json_group_array(DISTINCT substr(expense_date, 1, 7)) FROM previous
`;

// These statements run inside the same D1 transaction as the expense writes.
export function registrationNotice(db, message, revision, lines, now) {
  return db.prepare(`
    WITH previous AS (${activeLines}), incoming AS (
      SELECT json_extract(value, '$.lineNumber'), json_extract(value, '$.expenseDate'),
        json_extract(value, '$.item'), json_extract(value, '$.category'), json_extract(value, '$.amount')
      FROM json_each(?3)
    )
    INSERT INTO discord_notifications (notice_key, channel_id, user_id, kind, message_id, payload, available_at)
    SELECT 'registration:' || message_id || ':' || ?2, channel_id, user_id, 'registration', message_id,
      json_object('lines', json(?3), 'previousMonths', json((${affectedMonths})), 'edited', ?4), ?5
    FROM discord_messages
    WHERE message_id = ?1 AND revision = ?2 AND channel_id = ?6 AND user_id = ?7 AND deleted_at IS NULL AND (
      EXISTS (SELECT * FROM incoming EXCEPT SELECT * FROM previous)
      OR EXISTS (SELECT * FROM previous EXCEPT SELECT * FROM incoming)
    )
    ON CONFLICT (notice_key) DO NOTHING
  `).bind(message.id, revision, lines, Number(message.edited_timestamp != null), now, message.channel_id, message.author.id);
}

export function deletionCheck(db, messageId, now) {
  return db.prepare(`
    WITH previous AS (${activeLines})
    INSERT INTO discord_notifications (notice_key, channel_id, user_id, kind, message_id, payload, available_at)
    SELECT 'deletion:' || message_id, channel_id, user_id, 'overage_check', message_id,
      json_object('previousMonths', json((${affectedMonths}))), ?2
    FROM discord_messages WHERE message_id = ?1 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM previous)
    ON CONFLICT (notice_key) DO NOTHING
  `).bind(messageId, now);
}

export async function queueMonthlyReports(db, channel, users, month, now) {
  await db.prepare(`
    INSERT INTO discord_notifications (notice_key, channel_id, user_id, kind, month, available_at)
    SELECT 'monthly:' || ?1 || ':' || value || ':' || ?3, ?1, value, 'monthly', ?3, ?4
    FROM json_each(?2) WHERE true
    ON CONFLICT (notice_key) DO NOTHING
  `).bind(channel, JSON.stringify(users), month, now).run();
}

export async function queueOverage(db, job, month, now) {
  await db.prepare(`
    INSERT INTO discord_notifications (notice_key, channel_id, user_id, kind, month, available_at, payload)
    VALUES ('overage:' || ?1 || ':' || ?2 || ':' || ?3, ?1, ?2, 'overage', ?3, ?4, ?5)
    ON CONFLICT (notice_key) DO UPDATE SET
      state = CASE WHEN state = 'skipped' THEN 'pending' ELSE state END,
      available_at = CASE WHEN state = 'skipped' THEN excluded.available_at ELSE available_at END,
      attempts = CASE WHEN state = 'skipped' THEN 0 ELSE attempts END,
      payload = excluded.payload
    WHERE state IN ('skipped', 'sending')
  `).bind(job.channel_id, job.user_id, month, now, JSON.stringify(crypto.randomUUID())).run();
}

export async function registrationIsCurrent(db, job) {
  const row = await db.prepare(`
    SELECT deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM discord_notifications
      WHERE kind = 'registration' AND message_id = ?1 AND notice_key > ?2
    ) AS current
    FROM discord_messages WHERE message_id = ?1
  `).bind(job.message_id, job.notice_key).first();
  return row?.current === 1;
}

export async function claimNotice(db, channel, users, now) {
  const leaseMs = 120_000;
  return db.prepare(`
    UPDATE discord_notifications SET state = 'sending', claim_token = ?4,
      available_at = ?1 + ?5, attempts = attempts + 1
    WHERE notice_key = (
      SELECT notice_key FROM discord_notifications
      WHERE channel_id = ?2 AND available_at <= ?1 AND state IN ('pending', 'retry', 'sending')
        AND user_id IN (SELECT value FROM json_each(?3))
        AND NOT EXISTS (SELECT 1 FROM discord_sync WHERE channel_id = ?2 AND retry_not_before > ?1)
      ORDER BY available_at, notice_key LIMIT 1
    )
    RETURNING *
  `).bind(now, channel, JSON.stringify(users), crypto.randomUUID(), leaseMs).first();
}

export function finishNotice(db, job, { state, now, error = null, messageId = null, retryAt = now }) {
  // An expense change may queue a fresh overage check while this lease is active.
  return db.prepare(`
    UPDATE discord_notifications
    SET state = CASE WHEN kind = 'overage' AND ?3 = 'skipped' AND payload <> ?8 THEN 'pending' ELSE ?3 END,
      attempts = CASE WHEN kind = 'overage' AND ?3 = 'skipped' THEN 0 ELSE attempts END,
      claim_token = NULL, available_at = ?4, last_error = ?5,
      discord_message_id = ?6, sent_at = ?7
    WHERE notice_key = ?1 AND claim_token = ?2
  `).bind(job.notice_key, job.claim_token, state, retryAt, error, messageId,
    state === "sent" ? now : null, job.payload).run();
}

export function postponeDiscord(db, channel, retryAt) {
  return db.prepare(`
    INSERT INTO discord_sync (channel_id, retry_not_before) VALUES (?, ?)
    ON CONFLICT (channel_id) DO UPDATE SET retry_not_before = max(retry_not_before, excluded.retry_not_before)
  `).bind(channel, retryAt).run();
}
