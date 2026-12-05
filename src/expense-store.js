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
  EXISTS (SELECT 1 FROM discord_messages WHERE message_id = ?1 AND revision = ?2 AND deleted_at IS NULL)
`;

const removeObsoleteLines = `
  UPDATE expenses SET deleted_at = ?4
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

function messageRevision(message) {
  // Discord can supply fractions finer than JavaScript's Date precision.
  const timestamp = message.edited_timestamp ?? message.timestamp;
  const second = new Date(timestamp).toISOString().slice(0, 19);
  const fraction = timestamp.match(/\.(\d+)/)?.[1] ?? "";
  return `${second}.${fraction.padEnd(9, "0")}Z`;
}

export async function saveExpenseMessages(db, entries, checkedAt = Date.now()) {
  const statements = [];
  const upserts = [];
  const reviewedAt = new Date(checkedAt).toISOString();
  for (const { message, expenses, notify } of entries) {
    // An empty body can also mean Discord withheld message content.
    const readable = message.content || message.attachments?.length || message.embeds?.length;
    const revision = readable ? messageRevision(message) : null;
    statements.push(db.prepare(trackMessage).bind(message.id, message.channel_id, message.author.id,
      Date.parse(message.timestamp), revision, Number(expenses.length > 0), checkedAt, checkedAt - recentMessageMs));
    if (revision === null) continue;

    const lines = JSON.stringify(expenses.map(({ lineNumber, expenseDate, item, category, categorySpecified, amount }) =>
      ({ lineNumber, expenseDate, item, category, categorySpecified, amount })));
    if (notify) statements.push(registrationNotice(db, message, revision, lines, checkedAt));
    statements.push(db.prepare(removeObsoleteLines).bind(message.id, revision, lines, reviewedAt));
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

export async function markMessageDeleted(db, id, checkedAt, notify = false) {
  const deletedAt = new Date(checkedAt).toISOString();
  await db.batch([
    ...(notify ? [deletionCheck(db, id, checkedAt)] : []),
    db.prepare("UPDATE discord_messages SET deleted_at = ? WHERE message_id = ? AND deleted_at IS NULL")
      .bind(deletedAt, id),
    db.prepare("UPDATE expenses SET deleted_at = ? WHERE message_id = ? AND deleted_at IS NULL")
      .bind(deletedAt, id)
  ]);
}

export async function messagesToReview(db, channel, users, hadExpenses, now, limit) {
  const { results } = await db.prepare(`
    SELECT message_id FROM discord_messages
    WHERE channel_id = ? AND had_expenses = ? AND deleted_at IS NULL
      AND checked_at <= ? AND posted_at >= ?
      AND user_id IN (SELECT value FROM json_each(?))
    ORDER BY checked_at, message_id LIMIT ?
  `).bind(channel, Number(hadExpenses), now - 15 * 60 * 1000,
    hadExpenses ? -8640000000000000 : now - recentMessageMs, JSON.stringify(users), limit).all();
  return results.map(row => row.message_id);
}
