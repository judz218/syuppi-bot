import { createDiscordOutput } from "./discord-output.js";
import { retryableDiscordStatus } from "./discord.js";

// One page at most, leaving capacity for review, permission checks and notices.
const maxPuts = 25;
const parallel = 3;

export function reactionSender(env, channel, now, limit = maxPuts) {
  let remaining = limit;
  let deadline;
  return async (batchId = null) => {
    deadline ??= Date.now() + 8000;
    if (remaining <= 0 || Date.now() >= deadline) return;
    try {
      remaining -= await sendReactions(env, channel, now, remaining, deadline, batchId);
    } catch {
      remaining = 0;
      console.warn("リアクションの送信状態を更新できませんでした。次回再確認します。");
    }
  };
}

async function sendReactions(env, channel, now, limit, deadline, batchId) {
  const db = env.DB;
  const token = crypto.randomUUID();
  const clock = () => Math.max(now, Date.now());
  const started = clock();
  const output = createDiscordOutput(env);
  // Target the just-committed page before draining older retries with spare capacity.
  const source = batchId ? "expense_changes INDEXED BY expense_changes_batch" : "expense_changes";
  const filter = batchId ? "AND batch_id = ?5" : "";
  const params = [channel, started, token, limit];
  if (batchId) params.push(batchId);
  const { results } = await db.prepare(`
    UPDATE expense_changes SET reaction_token = ?3, reaction_due = ?2 + 120000
    WHERE id IN (
      SELECT id FROM ${source}
      WHERE channel_id = ?1 AND reaction_due <= ?2 ${filter}
        AND NOT EXISTS (SELECT 1 FROM expense_changes
          WHERE channel_id = ?1 AND reaction_error = '429' AND reaction_due > ?2)
      ORDER BY reaction_due, id LIMIT ?4
    )
    RETURNING id, message_id, reaction_attempts,
      EXISTS (SELECT 1 FROM expenses e WHERE e.message_id = expense_changes.message_id
        AND e.deleted_at IS NULL) AND NOT EXISTS (SELECT 1 FROM expense_changes newer
        WHERE newer.message_id = expense_changes.message_id AND newer.id > expense_changes.id) AS active
  `).bind(...params).all();
  if (!results.length) return 0;

  const outcomes = [];
  let blockedUntil = 0;
  async function react(row) {
    const outcome = { id: row.id, due: null, error: null };
    if (!row.active) return outcome;
    try {
      await output.addReaction(row.message_id, "✅");
    } catch (error) {
      const status = error.status;
      outcome.error = String(status ?? "network");
      const permission = status === 401 || status === 403;
      const delay = status === 429 ? error.retryAfterMs : permission ? 3600000
        : Math.min(3600000, 60000 * 2 ** row.reaction_attempts);
      if (permission || retryableDiscordStatus(status)) outcome.due = clock() + delay;
      if (status === 429 || permission) blockedUntil = Math.max(blockedUntil, outcome.due);
    }
    return outcome;
  }

  for (let i = 0; i < results.length && !blockedUntil && Date.now() < deadline; i += parallel) {
    outcomes.push(...await Promise.all(results.slice(i, i + parallel).map(react)));
  }

  // Release unattempted leases without counting an attempt. Repeating a PUT
  // after a lost response only restores this bot's own reaction.
  const updates = results.map((row, i) => outcomes[i]
    ? { ...outcomes[i], attempted: 1 }
    : { id: row.id, due: blockedUntil || clock(), error: null, attempted: 0 });
  await db.prepare(`
    UPDATE expense_changes
    SET reaction_token = NULL, reaction_due = json_extract(j.value,'$.due'),
      reaction_attempts = reaction_attempts + json_extract(j.value,'$.attempted'),
      reaction_error = json_extract(j.value,'$.error')
    FROM json_each(?1) j
    WHERE expense_changes.id = json_extract(j.value,'$.id') AND reaction_token = ?2
  `).bind(JSON.stringify(updates), token).run();
  return blockedUntil ? limit : results.length;
}
