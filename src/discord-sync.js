import { createDiscordClient, isNewer } from "./discord.js";
import { parseExpenseLines } from "./expenses.js";
import { markMessageDeleted, messageRevision, messagesToReview, saveExpenseMessages } from "./expense-store.js";
import { postponeDiscord } from "./notification-store.js";
import { questionText } from "./question-intent.js";
import { enqueueCommands, readCommand } from "./households.js";
import { enqueueQuestions } from "./question-store.js";

export const syncPageSize = 25;
export const reviewLimit = 2;

async function syncNewMessages(db, client, state, now, notifications, botToken, limit) {
  const messages = await client.list({ before: state.sweep_before_id, limit });
  const last = state.last_message_id;
  if (state.sweep_high_id === null && last !== null && messages.length > 0 && !isNewer(messages[0].id, last)) return true;
  const high = state.sweep_high_id ?? messages[0]?.id;
  if (!high) return true;

  const oldest = messages.at(-1)?.id;
  // Missing READ_MESSAGE_HISTORY can produce an empty list rather than a 403.
  // Do not finish an in-progress sweep on an empty page without proof of visibility.
  if (!oldest && (await client.list({ limit: 1 })).length === 0) return false;
  const finished = messages.length < limit || (last !== null && !isNewer(oldest, last));
  const entries = messages.filter(message => (last === null || isNewer(message.id, last)) && client.canRead(message))
    .map(message => ({ message, expenses: parseExpenseLines(message),
      notify: notifications && (last !== null || Date.parse(message.timestamp) > state.notification_since) }));

  await saveExpenseMessages(db, entries, now);
  const questions = [];
  const commands = [];
  for (const { message, notify } of entries) {
    if (!notify) continue;
    const command = message.edited_timestamp == null ? readCommand(message) : null;
    if (command) commands.push(command);
    const question = questionText(message.content, botToken);
    if (question !== undefined) questions.push({ id: message.id, channel: client.channel,
      user: message.author.id, time: Date.parse(message.timestamp), question });
  }
  try {
    await enqueueCommands(db, commands);
    await enqueueQuestions(db, questions, now);
  } catch {
    // Revisit this page next run. Already committed expenses and notifications can proceed.
    console.warn("質問またはコマンドを保存できませんでした。次回の定期処理で同じページを再取得します。");
    return false;
  }
  const next = {
    last_message_id: finished ? high : last,
    sweep_high_id: finished ? null : high,
    sweep_before_id: finished ? null : oldest
  };
  // Compare against the state observed before the fetch, so an overlapping run cannot rewind it.
  const { meta } = await db.prepare(`
    INSERT INTO discord_sync (channel_id, last_message_id, sweep_high_id, sweep_before_id)
    VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (channel_id) DO UPDATE SET
      last_message_id = ?2, sweep_high_id = ?3, sweep_before_id = ?4
    WHERE last_message_id IS ?5 AND sweep_high_id IS ?6 AND sweep_before_id IS ?7
  `).bind(client.channel, next.last_message_id, next.sweep_high_id, next.sweep_before_id,
    last, state.sweep_high_id, state.sweep_before_id).run();
  return meta.changes > 0 && finished;
}

async function reviewMessages(db, client, now, notify) {
  for (const hadExpenses of [true, false]) {
    const pending = await messagesToReview(db, client.channel, hadExpenses, now, reviewLimit);
    const unchanged = [];
    for (const { message_id: id, revision, user_id: userId } of pending) {
      const message = await client.get(id);
      if (message === null) {
        await markMessageDeleted(db, id, now, notify);
      } else if (client.canRead(message) && message.author.id === userId
        && revision !== messageRevision(message)) {
        await saveExpenseMessages(db, [{ message, expenses: parseExpenseLines(message), notify }], now);
      } else {
        unchanged.push(id);
      }
    }
    if (unchanged.length > 0) {
      await db.prepare(`
        UPDATE discord_messages SET checked_at = ?1
        WHERE message_id IN (SELECT value FROM json_each(?2)) AND checked_at < ?1 AND deleted_at IS NULL
      `).bind(now, JSON.stringify(unchanged)).run();
    }
  }
}

export async function syncDiscord(env, now = Date.now(), { notifications = false, review = true } = {}) {
  const db = env.DB;
  if (!db) throw new Error("D1 バインディング DB が必要です。");
  const client = createDiscordClient(env);
  let state = await db.prepare("SELECT * FROM discord_sync WHERE channel_id = ?").bind(client.channel).first()
    ?? { last_message_id: null, sweep_high_id: null, sweep_before_id: null, retry_not_before: 0, notification_since: null };
  if (state.retry_not_before > Math.max(Date.now(), now)) return null;
  if (notifications && state.last_message_id === null && state.notification_since === null) {
    state = await db.prepare(`
      INSERT INTO discord_sync (channel_id, notification_since) VALUES (?, ?)
      ON CONFLICT (channel_id) DO UPDATE SET notification_since = coalesce(notification_since, excluded.notification_since)
      RETURNING *
    `).bind(client.channel, now).first();
  }

  try {
    const configured = Number(env.SYNC_PAGE_SIZE);
    const limit = Number.isInteger(configured) && configured >= 1 && configured <= syncPageSize ? configured : syncPageSize;
    const readyForReport = await syncNewMessages(db, client, state, now, notifications, env.DISCORD_BOT_TOKEN?.trim(), limit);
    if (review) await reviewMessages(db, client, now, notifications && state.last_message_id !== null);
    return { client, readyForReport };
  } catch (error) {
    if (error.status !== 429) throw error;
    const retryAt = Math.max(Date.now(), now) + error.retryAfterMs;
    await postponeDiscord(db, client.channel, retryAt);
    console.warn(`Discord API HTTP 429。次回取得は ${new Date(retryAt).toISOString()} 以降です。`);
    return null;
  }
}
