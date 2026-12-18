import { snowflakeAt } from "./discord.js";
import { deletionCheck, registrationNotice } from "./notification-store.js";

export const recentMessageMs = 7 * 24 * 60 * 60 * 1000;

const trackMessage = `
  INSERT INTO discord_messages (
    message_id, channel_id, user_id, posted_at, revision, had_expenses, checked_at
  )
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
  WHERE ?6 = 1 OR ?4 >= ?8 OR EXISTS (SELECT 1 FROM discord_messages WHERE message_id = ?1)
  ON CONFLICT (message_id) DO UPDATE SET
    revision = CASE WHEN revision IS NULL OR revision < excluded.revision
      THEN COALESCE(excluded.revision, revision) ELSE revision END,
    had_expenses = CASE WHEN revision IS NULL OR revision <= excluded.revision
      THEN max(had_expenses, excluded.had_expenses) ELSE had_expenses END,
    checked_at = max(checked_at, excluded.checked_at)
  WHERE deleted_at IS NULL AND channel_id = excluded.channel_id AND user_id = excluded.user_id
`;

const revisionIsCurrent = `
  EXISTS (SELECT 1 FROM discord_messages
    WHERE message_id = ?1 AND revision = ?2 AND channel_id = ?4 AND user_id = ?5 AND deleted_at IS NULL)
`;

const removeObsoleteLines = `
  UPDATE expenses SET deleted_at = ?6
  WHERE message_id = ?1 AND deleted_at IS NULL AND ${revisionIsCurrent}
    AND line_number NOT IN (SELECT json_extract(value, '$.lineNumber') FROM json_each(?3))
`;

const upsertLines = `
  INSERT INTO expenses (
    message_id, line_number, channel_id, user_id, expense_date, item, category,
    amount, posted_at, source_edited_at
  )
  SELECT ?1, json_extract(value, '$.lineNumber'), ?4, ?5,
    json_extract(value, '$.expenseDate'), json_extract(value, '$.item'),
    json_extract(value, '$.category'), json_extract(value, '$.amount'), ?6, ?7
  FROM json_each(?3) WHERE ${revisionIsCurrent}
  ON CONFLICT (message_id, line_number) DO UPDATE SET
    expense_date = excluded.expense_date, item = excluded.item, category = excluded.category,
    amount = excluded.amount, source_edited_at = excluded.source_edited_at, deleted_at = NULL
  WHERE expenses.deleted_at IS NOT NULL OR expenses.source_edited_at IS NOT excluded.source_edited_at
    OR expenses.expense_date <> excluded.expense_date OR expenses.item <> excluded.item
    OR expenses.category <> excluded.category OR expenses.amount <> excluded.amount
`;

export function messageRevision(message) {
  // An empty body can also mean Discord withheld message content.
  if (!message.content && !message.attachments?.length && !message.embeds?.length) return null;
  // Discord can supply fractions finer than JavaScript's Date precision.
  const timestamp = message.edited_timestamp ?? message.timestamp;
  const second = new Date(timestamp).toISOString().slice(0, 19);
  const fraction = timestamp.match(/\.(\d+)/)?.[1] ?? "";
  return `${second}.${fraction.padEnd(9, "0").slice(0, 9)}Z`;
}

export async function saveExpenseMessages(db, entries, checkedAt = Date.now(), batchId = crypto.randomUUID()) {
  const statements = [];
  const upserts = [];
  const reviewedAt = new Date(checkedAt).toISOString();
  for (const { message, expenses, notify } of entries) {
    const revision = messageRevision(message);
    statements.push(db.prepare(trackMessage).bind(message.id, message.channel_id, message.author.id,
      Date.parse(message.timestamp), revision, Number(expenses.length > 0), checkedAt, checkedAt - recentMessageMs));
    if (revision === null) continue;

    const lines = JSON.stringify(expenses.map(({ lineNumber, expenseDate, item, category, categorySpecified, amount }) =>
      ({ lineNumber, expenseDate, item, category, categorySpecified, amount })));
    if (notify) statements.push(registrationNotice(db, message, revision, lines, checkedAt, batchId, expenses));
    statements.push(db.prepare(removeObsoleteLines).bind(message.id, revision, lines,
      message.channel_id, message.author.id, reviewedAt));
    if (expenses.length > 0) {
      upserts.push(statements.length);
      statements.push(db.prepare(upsertLines).bind(message.id, revision, lines,
        message.channel_id, message.author.id, message.timestamp, message.edited_timestamp ?? null));
    }
  }
  if (statements.length === 0) return 0;
  const results = await db.batch(statements);
  return upserts.reduce((total, index) => total + results[index].meta.changes, 0);
}

export async function markMessageDeleted(db, id, checkedAt, notify = false, batchId = crypto.randomUUID()) {
  const deletedAt = new Date(checkedAt).toISOString();
  await db.batch([
    ...(notify ? [deletionCheck(db, id, checkedAt, batchId)] : []),
    db.prepare("UPDATE discord_messages SET deleted_at = ? WHERE message_id = ? AND deleted_at IS NULL")
      .bind(deletedAt, id),
    db.prepare("UPDATE expenses SET deleted_at = ? WHERE message_id = ? AND deleted_at IS NULL")
      .bind(deletedAt, id),
    db.prepare(`
      UPDATE expense_questions SET state = 'failed', question = NULL, claim_token = NULL, delivery_issue = 'source_deleted'
      WHERE message_id = ? AND state IN ('queued', 'interpreting', 'ready', 'sending')
    `).bind(id)
  ]);
}

const priorityWindow = 86_400_000;

export async function recentReviews(db, channel, now, limit) {
  // Use the existing snowflake primary key to bound the scan to one day.
  // Unary + prevents SQLite from picking the channel-wide review index instead.
  // At a digit-width transition rely on posted_at alone.
  const start = snowflakeAt(now - priorityWindow);
  const end = snowflakeAt(now + 1);
  const bounds = start.length === end.length ? "AND message_id >= ?5 AND message_id < ?6" : "";
  const args = [channel, now - priorityWindow, now, limit];
  if (bounds) args.push(start, end);
  const { results } = await db.prepare(`
    SELECT message_id, user_id, revision FROM discord_messages
    WHERE +channel_id = ?1 AND posted_at >= ?2 AND checked_at < ?3 AND deleted_at IS NULL
      ${bounds}
    ORDER BY checked_at, had_expenses DESC, posted_at DESC, message_id LIMIT ?4
  `).bind(...args).all();
  return results;
}

export async function messagesToReview(db, channel, hadExpenses, now, limit) {
  // Select 7-day rows through the date index before sorting recent chat by last check.
  // Sorting all chat by last check would repeatedly scan expired rows.
  const source = hadExpenses ? "discord_messages WHERE had_expenses = 1"
    : "discord_messages INDEXED BY discord_messages_recent_review WHERE had_expenses = 0 AND posted_at >= ?5";
  const args = [channel, now - 15 * 60 * 1000, limit, now - priorityWindow];
  if (!hadExpenses) args.push(now - recentMessageMs);
  const { results } = await db.prepare(`
    SELECT message_id, user_id, revision FROM ${source}
      AND channel_id = ?1 AND deleted_at IS NULL AND checked_at <= ?2 AND posted_at < ?4
    ORDER BY checked_at, message_id LIMIT ?3
  `).bind(...args).all();
  return results;
}
