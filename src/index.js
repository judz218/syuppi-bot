import { createDiscordClient } from "./discord.js";
import { parseExpenseLines } from "./expenses.js";
import { syncDiscord } from "./discord-sync.js";
import { sendExpenseNotifications } from "./expense-notifications.js";
import { processExpenseQuestion } from "./expense-questions.js";

export async function readMessages(env) {
  const client = createDiscordClient(env);
  return (await client.list()).filter(client.canRead);
}

export async function processDiscord(env) {
  const messages = await readMessages(env);
  const expenses = messages.flatMap(parseExpenseLines);
  console.log(`対象投稿 ${messages.length} 件、本文あり ${messages.filter(message => message.content).length} 件、出費 ${expenses.length} 件`);
}

export default {
  async scheduled(controller, env) {
    const now = controller?.scheduledTime ?? Date.now();
    const synced = await syncDiscord(env, now, { notifications: true });
    if (!synced) return;
    const idle = await sendExpenseNotifications(env, synced.client, now, synced.readyForReport);
    if (synced.readyForReport && idle) {
      try {
        await processExpenseQuestion(env, synced.client, now);
      } catch {
        console.warn("質問処理を完了できませんでした。次回以降の定期処理で再開します。");
      }
    }
  }
};
