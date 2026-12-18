import { groupFor } from "./households.js";

const activeLines = `
  SELECT line_number, expense_date, item, category, amount
  FROM expenses WHERE message_id = ?1 AND deleted_at IS NULL
`;

const affectedMonths = `
  SELECT json_group_array(DISTINCT substr(expense_date, 1, 7)) FROM previous
`;

// Both deleted posts and edits use the rows visible immediately before the write.
function changeStatement(db) {
  return db.prepare(`
    WITH previous AS (${activeLines}), incoming AS (
      SELECT json_extract(value, '$.lineNumber'), json_extract(value, '$.expenseDate'),
        json_extract(value, '$.item'), json_extract(value, '$.category'), json_extract(value, '$.amount')
      FROM json_each(?3)
    ), removed AS (SELECT * FROM previous EXCEPT SELECT * FROM incoming),
       added AS (SELECT * FROM incoming EXCEPT SELECT * FROM previous)
    INSERT INTO expense_changes(channel_id, message_id, user_id, batch_id, created_at, payload, reaction_due)
    SELECT channel_id, message_id, user_id, ?4, ?5, json_object(
      'before', (SELECT count(*) FROM removed),
      'after', (SELECT count(*) FROM added),
      'delta', ?6 - (SELECT coalesce(sum(amount), 0) FROM previous),
      'months', json((${affectedMonths})),
      'categories', json(?7)
    ), CASE WHEN json_array_length(?3) > 0 THEN ?5 END
    FROM discord_messages WHERE message_id = ?1 AND deleted_at IS NULL
      AND (?2 IS NULL OR (revision = ?2 AND channel_id = ?8 AND user_id = ?9))
      AND (EXISTS (SELECT 1 FROM added) OR EXISTS (SELECT 1 FROM removed))
  `);
}

export function registrationNotice(db, message, revision, lines, now, batchId, expenses) {
  const categories = new Map();
  let total = 0;
  for (const line of expenses) {
    total += line.amount;
    const month = line.expenseDate.slice(0, 7);
    if (!categories.has(month)) categories.set(month, new Set());
    if (line.categorySpecified) categories.get(month).add(line.category);
  }
  const months = Array.from(categories, ([month, names]) => [month, [...names]]);
  return changeStatement(db).bind(message.id, revision, lines, batchId, now, total,
    JSON.stringify(months), message.channel_id, message.author.id);
}

export function deletionCheck(db, messageId, now, batchId) {
  return changeStatement(db).bind(messageId, null, "[]", batchId, now, 0, "[]", null, null);
}

// Resolve membership after processing account commands. A crash cannot leave a
// half-converted batch. Each sync contains at most one page plus review slots.
export async function queueSummaries(db, channel) {
  const { results } = await db.prepare(`
    SELECT batch_id FROM expense_changes INDEXED BY expense_changes_batch
    WHERE channel_id = ? AND batch_id IS NOT NULL
    GROUP BY batch_id ORDER BY min(id) LIMIT 8
  `).bind(channel).all();
  if (!results.length) return;
  const batches = JSON.stringify(results.map(row => row.batch_id));
  await db.batch([
    db.prepare(`
      WITH changes AS (
        SELECT c.*, coalesce('g' || m.group_id, c.user_id) AS household
        FROM expense_changes c LEFT JOIN household_members m
          ON m.channel_id = c.channel_id AND m.user_id = c.user_id
        WHERE c.channel_id = ?1 AND c.batch_id IN (SELECT value FROM json_each(?2))
      )
      INSERT INTO discord_notifications(notice_key, channel_id, user_id, kind, available_at, payload)
      SELECT 'summary:' || batch_id || ':' || household, ?1, min(user_id), 'registration', min(created_at),
        json_group_array(id) FROM changes GROUP BY batch_id, household
    `).bind(channel, batches),
    db.prepare("UPDATE expense_changes SET batch_id = NULL WHERE channel_id = ? AND batch_id IN (SELECT value FROM json_each(?))")
      .bind(channel, batches)
  ]);
}

export async function currentChanges(db, job) {
  const { results } = await db.prepare(`
    SELECT user_id, payload FROM expense_changes c WHERE id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM expense_changes newer WHERE newer.message_id = c.message_id AND newer.id > c.id)
  `).bind(job.payload).all();
  return results.map(row => ({ user: row.user_id, ...JSON.parse(row.payload) }));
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
