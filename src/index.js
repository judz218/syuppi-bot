import { parseExpenseLines } from "./expenses.js";
import { saveExpenseMessages } from "./expense-store.js";

export async function readMessages(env) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const channel = env.DISCORD_CHANNEL_ID?.trim();
  const users = (env.DISCORD_ALLOWED_USER_IDS ?? "").split(",").map(id => id.trim());
  const validId = id => /^\d{17,20}$/.test(id);
  if (!token || !validId(channel) || !users.every(validId)) {
    throw new Error(".dev.vars のトークン、チャンネルID、許可ユーザーIDを確認してください。");
  }
  const response = await fetch(`https://discord.com/api/v10/channels/${channel}/messages?limit=50`, {
    headers: { Authorization: `Bot ${token}` },
    redirect: "error"
  });
  if (!response.ok) throw new Error(`Discord API HTTP ${response.status}`);
  const messages = await response.json();
  return messages.filter(m => m.channel_id === channel && users.includes(m.author?.id)
    && !m.author.bot && !m.webhook_id && (m.type === 0 || m.type === 19));
}

export async function processDiscord(env, { save = false } = {}) {
  if (save && !env.DB) throw new Error("D1 バインディング DB が必要です。");
  const messages = await readMessages(env);
  const entries = messages.map(message => ({ message, expenses: parseExpenseLines(message) }));
  const expenseCount = entries.reduce((total, entry) => total + entry.expenses.length, 0);
  const savedCount = save ? await saveExpenseMessages(env.DB, entries) : null;
  const saveSummary = save ? `、新規保存 ${savedCount} 件` : "";
  console.log(`対象投稿 ${messages.length} 件、本文あり ${messages.filter(m => m.content).length} 件、出費 ${expenseCount} 件${saveSummary}`);
}

export default {
  async scheduled(controller, env) {
    await processDiscord(env, { save: true });
  }
};
