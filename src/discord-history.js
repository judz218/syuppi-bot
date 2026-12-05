import { createDiscordClient, DiscordError, snowflakeAt } from "./discord.js";
import { parseExpenseLines } from "./expenses.js";
import { saveExpenseMessages } from "./expense-store.js";

const dayMs = 86_400_000;

function dayStart(value) {
  const utc = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(utc.getTime())
    || utc.toISOString().slice(0, 10) !== value) {
    throw new RangeError("取り込み期間は実在する日付（YYYY-MM-DD、日本時間）で指定してください。");
  }
  return utc.getTime() - 9 * 60 * 60 * 1000;
}

export function historyPeriod(from, to) {
  const fromTime = from === undefined ? -Infinity : dayStart(from);
  const toTime = to === undefined ? Infinity : dayStart(to) + dayMs;
  if (fromTime >= toTime) throw new RangeError("取り込み終了日は開始日以降にしてください。");
  return { fromTime, toTime };
}

async function readHistoryPage(client, before) {
  for (let retry = 0; ; retry++) {
    try {
      return await client.list({ before });
    } catch (error) {
      const retryable = error instanceof DiscordError && (!error.status || error.status === 429 || error.status >= 500);
      const delay = error.retryAfterMs ?? 500 * 2 ** retry;
      if (!retryable || retry >= 2 || delay > 30_000) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export async function importDiscordHistory(env, { from, to, dryRun = false } = {}) {
  const { fromTime, toTime } = historyPeriod(from, to);
  const client = createDiscordClient(env);
  if (!dryRun && !env.DB) throw new Error("D1 バインディング DB が必要です。");

  const counts = { pages: 0, messages: 0, expenseLines: 0, writtenLines: 0 };
  let before = Number.isFinite(toTime) ? snowflakeAt(toTime) : null;
  while (before !== "0") {
    const messages = await readHistoryPage(client, before);
    if (messages.length === 0) break;
    counts.pages++;
    const entries = messages.filter(message => {
      const time = Date.parse(message.timestamp);
      return client.canRead(message) && time >= fromTime && time < toTime;
    }).map(message => ({ message, expenses: parseExpenseLines(message) }));
    counts.messages += entries.length;
    counts.expenseLines += entries.reduce((total, entry) => total + entry.expenses.length, 0);
    if (!dryRun) counts.writtenLines += await saveExpenseMessages(env.DB, entries);
    const oldest = messages.at(-1);
    if (Date.parse(oldest.timestamp) < fromTime) break;
    before = oldest.id;
  }
  return counts;
}
