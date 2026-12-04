const insertMessageExpenses = `
  INSERT INTO expenses (
    message_id, line_number, channel_id, user_id, expense_date, item, category,
    amount, posted_at, source_edited_at
  )
  SELECT ?1, json_extract(line.value, '$.lineNumber'), ?2, ?3,
    json_extract(line.value, '$.expenseDate'), json_extract(line.value, '$.item'),
    json_extract(line.value, '$.category'), json_extract(line.value, '$.amount'), ?4, ?5
  FROM json_each(?6) AS line
  WHERE NOT EXISTS (SELECT 1 FROM expenses WHERE message_id = ?1)
`;

export async function saveExpenseMessages(db, entries) {
  const statements = [];
  for (const { message, expenses } of entries) {
    if (expenses.length === 0) continue;
    // Save a complete first snapshot, including all valid line numbers.
    // A later poll must not mix new lines from an edit with this snapshot.
    const lines = expenses.map(({ lineNumber, expenseDate, item, category, amount }) =>
      ({ lineNumber, expenseDate, item, category, amount }));
    statements.push(db.prepare(insertMessageExpenses).bind(
      message.id, message.channel_id, message.author.id, message.timestamp,
      message.edited_timestamp ?? null, JSON.stringify(lines)
    ));
  }
  if (statements.length === 0) return 0;
  const results = await db.batch(statements);
  return results.reduce((total, result) => total + result.meta.changes, 0);
}
