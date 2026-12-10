import { groupFor } from "./households.js";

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
      answer = CASE WHEN state = 'interpreting' THEN ?4 ELSE answer END,
      interpretation_issue = CASE WHEN state = 'interpreting' THEN 'interrupted' ELSE interpretation_issue END,
      reply_attempts = reply_attempts + (state <> 'queued'),
      state = CASE WHEN state = 'queued' THEN 'interpreting' ELSE 'sending' END,
      claim_token = ?3, available_at = ?1 + 120000
    WHERE message_id = (
      SELECT message_id FROM expense_questions
      WHERE channel_id = ?2 AND available_at <= ?1
        AND state IN ('queued', 'interpreting', 'ready', 'sending')
        AND NOT EXISTS (SELECT 1 FROM discord_sync WHERE channel_id = ?2 AND retry_not_before > ?1)
      ORDER BY available_at, message_id LIMIT 1
    )
    RETURNING *
  `).bind(now, client.channel, crypto.randomUUID(), interruptedAnswer).first();
}

export async function reserveAiCall(db, day, limit, groupLimit, channel, user) {
  const callId = crypto.randomUUID();
  const [reservation] = await db.batch([
    db.prepare(`
      WITH current_members AS (
        SELECT user_id FROM household_members WHERE channel_id = ?5 AND group_id = ${groupFor("?5", "?6")}
        UNION SELECT ?6
      )
      INSERT INTO household_ai_calls (call_id, utc_day, members)
      SELECT ?1, ?2, (SELECT json_group_array(user_id) FROM current_members)
      WHERE NOT EXISTS (SELECT 1 FROM expense_ai_usage WHERE utc_day = ?2 AND (calls >= ?3 OR quota_exceeded = 1))
        AND (SELECT count(*) FROM household_ai_calls AS previous WHERE utc_day = ?2 AND EXISTS (
          SELECT 1 FROM json_each(previous.members) WHERE value IN current_members
        )) < ?4
    `).bind(callId, day, limit, groupLimit, channel, user),
    db.prepare(`
      INSERT INTO expense_ai_usage (utc_day, calls)
      SELECT ?1, 1 WHERE EXISTS (SELECT 1 FROM household_ai_calls WHERE call_id = ?2)
      ON CONFLICT (utc_day) DO UPDATE SET calls = calls + 1
    `).bind(day, callId),
    db.prepare("DELETE FROM household_ai_calls WHERE utc_day < date(?1, '-7 days')").bind(day)
  ]);
  return reservation.meta.changes === 1;
}

export async function blockAiDay(db, day) {
  await db.prepare("UPDATE expense_ai_usage SET quota_exceeded = 1 WHERE utc_day = ?").bind(day).run();
}

export function saveQuestionAnswer(db, job, { answer, issue }, now) {
  return db.prepare(`
    UPDATE expense_questions
    SET question = NULL, answer = ?3, interpretation_issue = ?4, state = 'sending', household_members = ?6,
      reply_attempts = reply_attempts + 1, available_at = ?5 + 120000
    WHERE message_id = ?1 AND claim_token = ?2 AND state = 'interpreting'
    RETURNING *
  `).bind(job.message_id, job.claim_token, answer, issue ?? null, now, job.household_members ?? null).first();
}

export function finishQuestion(db, job, { state, retryAt = 0, messageId = null, issue = null }) {
  return db.prepare(`
    UPDATE expense_questions SET state = ?3, available_at = ?4, discord_message_id = ?5,
      answer = CASE WHEN ?6 = 'household_changed' THEN NULL ELSE answer END,
      delivery_issue = ?6, claim_token = NULL
    WHERE message_id = ?1 AND claim_token = ?2
  `).bind(job.message_id, job.claim_token, state, retryAt, messageId, issue).run();
}
