export async function enqueueQuestions(db, questions, now) {
  if (questions.length === 0) return;
  await db.prepare(`
    INSERT INTO expense_questions (message_id, channel_id, user_id, posted_at, question, available_at)
    SELECT json_extract(value, '$.id'), json_extract(value, '$.channel'),
      json_extract(value, '$.user'), json_extract(value, '$.time'), json_extract(value, '$.question'), ?2
    FROM json_each(?1) AS entry
    WHERE NOT EXISTS (
      SELECT 1 FROM discord_messages
      WHERE message_id = json_extract(entry.value, '$.id') AND deleted_at IS NOT NULL
    )
    ON CONFLICT (message_id) DO NOTHING
  `).bind(JSON.stringify(questions), now).run();
}

export async function claimQuestion(db, client, now, interruptedAnswer) {
  return db.prepare(`
    UPDATE expense_questions
    SET question = CASE WHEN state = 'interpreting' THEN NULL ELSE question END,
      answer = CASE WHEN state = 'interpreting' THEN ?5 ELSE answer END,
      interpretation_issue = CASE WHEN state = 'interpreting' THEN 'interrupted' ELSE interpretation_issue END,
      reply_attempts = reply_attempts + (state <> 'queued'),
      state = CASE WHEN state = 'queued' THEN 'interpreting' ELSE 'sending' END,
      claim_token = ?4, available_at = ?1 + 120000
    WHERE message_id = (
      SELECT message_id FROM expense_questions
      WHERE channel_id = ?2 AND available_at <= ?1
        AND state IN ('queued', 'interpreting', 'ready', 'sending')
        AND user_id IN (SELECT value FROM json_each(?3))
        AND NOT EXISTS (SELECT 1 FROM discord_sync WHERE channel_id = ?2 AND retry_not_before > ?1)
      ORDER BY available_at, message_id LIMIT 1
    )
    RETURNING *
  `).bind(now, client.channel, JSON.stringify(client.users), crypto.randomUUID(), interruptedAnswer).first();
}

export async function reserveAiCall(db, day, limit) {
  const reserved = await db.prepare(`
    INSERT INTO expense_ai_usage (utc_day, calls)
    SELECT ?1, 1 WHERE ?2 > 0
    ON CONFLICT (utc_day) DO UPDATE SET calls = calls + 1
    WHERE calls < ?2 AND quota_exceeded = 0
    RETURNING calls
  `).bind(day, limit).first();
  return reserved !== null;
}

export async function blockAiDay(db, day) {
  await db.prepare("UPDATE expense_ai_usage SET quota_exceeded = 1 WHERE utc_day = ?").bind(day).run();
}

export function saveQuestionAnswer(db, job, { answer, issue }, now) {
  return db.prepare(`
    UPDATE expense_questions
    SET question = NULL, answer = ?3, interpretation_issue = ?4, state = 'sending',
      reply_attempts = reply_attempts + 1, available_at = ?5 + 120000
    WHERE message_id = ?1 AND claim_token = ?2 AND state = 'interpreting'
    RETURNING *
  `).bind(job.message_id, job.claim_token, answer, issue ?? null, now).first();
}

export function finishQuestion(db, job, { state, retryAt = 0, messageId = null, issue = null }) {
  return db.prepare(`
    UPDATE expense_questions SET state = ?3, available_at = ?4, discord_message_id = ?5,
      delivery_issue = ?6, claim_token = NULL
    WHERE message_id = ?1 AND claim_token = ?2
  `).bind(job.message_id, job.claim_token, state, retryAt, messageId, issue).run();
}
