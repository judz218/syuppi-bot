import { createDiscordClient, isNewer, validId } from "./discord.js";
import { reactionSender } from "./expense-reactions.js";
import { parseExpenseLines } from "./expenses.js";
import { markMessageDeleted, messageRevision, messagesToReview, recentReviews, saveExpenseMessages } from "./expense-store.js";
import { postponeDiscord } from "./notification-store.js";
import { questionText } from "./question-intent.js";
import { enqueueCommands, householdScope, readCommand } from "./households.js";
import { enqueueQuestions } from "./question-store.js";

export const syncPageSize = 25;
export const reviewLimit = 2;

async function syncNewMessages(db, client, state, now, notifications, botToken, limit, batchId, react) {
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

  await saveExpenseMessages(db, entries, now, batchId);
  // Persist first. Later cursor, review or command failures must not block confirmation.
  if (entries.some(entry => entry.notify && entry.expenses.length)) await react(batchId);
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

const recentLimit = 3;

async function applyReview(db, client, stored, message, now, notify, batchId) {
  if (message === null) {
    await markMessageDeleted(db, stored.message_id, now, notify, batchId);
    return "投稿の削除を集計に反映しました。";
  }
  if (!client.canRead(message) || (stored && message.author.id !== stored.user_id)) return null;
  const revision = messageRevision(message);
  if (revision === null) return null;
  if (stored?.revision === revision) return "出費に変更はありません。";
  if (stored?.revision && stored.revision > revision) return null;
  const expenses = parseExpenseLines(message);
  await saveExpenseMessages(db, [{ message, expenses, notify }], now, batchId);
  return expenses.length ? "出費を再確認し、集計に反映しました。" : "有効な出費はありません。集計に反映しました。";
}

async function reviewMessages(db, client, now, notify, recentOnly, batchId) {
  const pending = await recentReviews(db, client.channel, now, recentLimit);
  if (!recentOnly) {
    pending.push(...await messagesToReview(db, client.channel, true, now, reviewLimit));
    pending.push(...await messagesToReview(db, client.channel, false, now, 1));
  }
  const checked = [];
  let reviewed = 0;
  try {
    for (const row of pending) {
      checked.push(row.message_id);
      const message = await client.get(row.message_id);
      if (await applyReview(db, client, row, message, now, notify, batchId)) reviewed++;
    }
  } finally {
    // Move attempted rows to the back even when a single post repeatedly fails.
    if (checked.length) {
      await db.prepare(`
        UPDATE discord_messages SET checked_at = ?1
        WHERE message_id IN (SELECT value FROM json_each(?2)) AND checked_at < ?1 AND deleted_at IS NULL
      `).bind(now, JSON.stringify(checked)).run();
    }
  }
  return reviewed;
}

export function messageLinkId(link, guild, channel) {
  const match = /^https:\/\/(?:(?:canary|ptb)\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)\/?(?:\?[^#\s]*)?$/.exec(link.trim());
  return match && match[1] === guild && match[2] === channel && validId(match[3]) ? match[3] : null;
}

export async function refreshExpense(env, user, id, now) {
  const db = env.DB;
  const client = createDiscordClient(env);
  const denied = "本人または連携グループの投稿を指定してください。";
  const limited = "Discord API の取得制限中です。時間をおいてお試しください。";
  const stored = await db.prepare(`
    SELECT message_id, channel_id, user_id, revision, deleted_at FROM discord_messages WHERE message_id = ?
  `).bind(id).first();
  const allowed = async author => author === user || (await householdScope(db, client.channel, user)).users.includes(author);
  if (stored && (stored.channel_id !== client.channel || !await allowed(stored.user_id))) return denied;
  if (stored?.deleted_at) return "削除済みの投稿です。";
  const state = await db.prepare("SELECT retry_not_before FROM discord_sync WHERE channel_id = ?").bind(client.channel).first();
  if (state?.retry_not_before > now) return limited;
  let message;
  try {
    message = await client.get(id);
  } catch (error) {
    if (error.status === 429) {
      await postponeDiscord(db, client.channel, Date.now() + error.retryAfterMs);
      return limited;
    }
    return "投稿を取得できませんでした。権限とリンクを確認してください。出費は変更していません。";
  }
  // A missing post can only be attributed to an author using our saved record.
  if (!message && !stored) return denied;
  const author = message ? message.author?.id : stored.user_id;
  if (!validId(author) || !await allowed(author)) return denied;
  const batchId = crypto.randomUUID();
  const result = await applyReview(db, client, stored, message, now, true, batchId);
  if (result && message) await reactionSender(env, client.channel, now, 1)(batchId);
  return result
    ?? "投稿内容を確認できませんでした。出費は変更していません。";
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
    const batchId = crypto.randomUUID();
    const react = reactionSender(env, client.channel, now);
    const readyForReport = await syncNewMessages(db, client, state, now, notifications, env.DISCORD_BOT_TOKEN?.trim(), limit, batchId, react);
    const reviewed = review ? await reviewMessages(db, client, now, notifications && state.last_message_id !== null, review === "recent", batchId) : 0;
    if (notifications) await react();
    return { client, readyForReport, reviewed };
  } catch (error) {
    if (error.status !== 429) throw error;
    const retryAt = Math.max(Date.now(), now) + error.retryAfterMs;
    await postponeDiscord(db, client.channel, retryAt);
    console.warn(`Discord API HTTP 429。次回取得は ${new Date(retryAt).toISOString()} 以降です。`);
    return null;
  }
}
