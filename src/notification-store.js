import { groupFor } from "./households.js";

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

export async function queueMonthlyReports(db, channel, month, previousStart, monthEnd, now) {
  const scanInterval = 15 * 60 * 1000;
  // Avoid scanning two months of expense rows on every Cron tick.
  await db.batch([db.prepare(`
    WITH scan_window AS (
      SELECT ?3 AS first_day WHERE NOT EXISTS (
        SELECT 1 FROM household_report_scan WHERE channel_id = ?1 AND (month > ?2 OR (month = ?2 AND next_scan_at > ?5))
      )
    ), eligible AS (
      SELECT DISTINCT user_id FROM scan_window CROSS JOIN expenses
      WHERE channel_id = ?1 AND deleted_at IS NULL AND expense_date BETWEEN first_day AND ?4
    ), households AS (
      SELECT DISTINCT coalesce('g' || member.group_id, eligible.user_id) AS household,
        coalesce((SELECT min(user_id) FROM household_members
          WHERE channel_id = ?1 AND group_id = member.group_id), eligible.user_id) AS representative
      FROM eligible LEFT JOIN household_members AS member ON member.channel_id = ?1 AND member.user_id = eligible.user_id
    )
    INSERT INTO discord_notifications (notice_key, channel_id, user_id, kind, month, available_at)
    SELECT 'monthly:' || ?1 || ':' || household || ':' || ?2, ?1, representative, 'monthly', ?2, ?5
    FROM households WHERE true
    ON CONFLICT (notice_key) DO UPDATE SET state = 'pending', available_at = excluded.available_at, attempts = 0
    WHERE state = 'skipped' AND last_error = 'monthly_eligibility_changed' AND household_members IS NULL
  `).bind(channel, month, previousStart, monthEnd, now),
  db.prepare(`
    INSERT INTO household_report_scan (channel_id, month, next_scan_at) VALUES (?1, ?2, ?3)
    ON CONFLICT (channel_id) DO UPDATE SET month = ?2, next_scan_at = ?3
    WHERE (month < ?2 OR (month = ?2 AND next_scan_at <= ?4))
  `).bind(channel, month, now + scanInterval, now)]);
}

export async function queueOverage(db, job, month, now) {
  await db.prepare(`
    WITH household AS (SELECT ${groupFor("?1", "?2")} AS group_id)
    INSERT INTO discord_notifications (notice_key, channel_id, user_id, kind, month, available_at, payload)
    SELECT 'overage:' || ?1 || ':' || coalesce('g' || group_id, ?2) || ':' || ?3,
      ?1, ?2, 'overage', ?3, ?4, ?5
    FROM household WHERE true
    ON CONFLICT (notice_key) DO UPDATE SET
      state = CASE WHEN state = 'skipped' THEN 'pending' ELSE state END,
      available_at = CASE WHEN state = 'skipped' THEN excluded.available_at ELSE available_at END,
      attempts = CASE WHEN state = 'skipped' THEN 0 ELSE attempts END,
      payload = excluded.payload
    WHERE state IN ('skipped', 'sending') AND household_members IS NULL
  `).bind(job.channel_id, job.user_id, month, now, JSON.stringify(crypto.randomUUID())).run();
}

export async function reserveHouseholdNotice(db, job, group, users) {
  const result = await db.prepare(`
    UPDATE discord_notifications SET household_members = ?3
    WHERE notice_key = ?1 AND claim_token = ?2
      AND (household_members IS NULL OR household_members = ?3)
      AND (?4 IS NOT NULL OR ${groupFor("?5", "?8")} IS NULL)
      AND (?4 IS NULL OR ?3 = (
        SELECT json_group_array(user_id) FROM (
          SELECT user_id FROM household_members WHERE channel_id = ?5 AND group_id = ?4 ORDER BY user_id
        )
      ))
      AND NOT EXISTS (
        SELECT 1 FROM discord_notifications AS other
        WHERE other.channel_id = ?5 AND other.kind = ?6 AND other.kind IN ('monthly', 'overage')
          AND other.month = ?7 AND other.notice_key <> ?1
          AND (other.household_members IS NOT NULL OR other.state IN ('sent', 'retry', 'sending'))
          AND (other.household_members IS NOT NULL OR other.state <> 'sending' OR other.attempts > 1)
          AND EXISTS (
            SELECT 1 FROM json_each(coalesce(other.household_members, json_array(other.user_id)))
            WHERE value IN (SELECT value FROM json_each(?3))
          )
      )
    RETURNING notice_key
  `).bind(job.notice_key, job.claim_token, JSON.stringify(users), group, job.channel_id,
    job.kind, job.month, job.user_id).first();
  return result !== null;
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

export async function claimNotice(db, channel, now, noticeKey = null) {
  const leaseMs = 120_000;
  return db.prepare(`
    UPDATE discord_notifications SET state = 'sending', claim_token = ?3,
      available_at = ?1 + ?4, attempts = attempts + 1
    WHERE notice_key = (
      SELECT notice_key FROM discord_notifications
      WHERE channel_id = ?2 AND available_at <= ?1 AND state IN ('pending', 'retry', 'sending')
        AND (?5 IS NULL OR notice_key = ?5)
        AND NOT EXISTS (SELECT 1 FROM discord_sync WHERE channel_id = ?2 AND retry_not_before > ?1)
      ORDER BY available_at, notice_key LIMIT 1
    )
    RETURNING *
  `).bind(now, channel, crypto.randomUUID(), leaseMs, noticeKey).first();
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
