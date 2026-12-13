import { createDiscordClient, DiscordError } from "./discord.js";
import { parseExpenseLines } from "./expenses.js";
import { syncDiscord } from "./discord-sync.js";
import { sendExpenseNotifications } from "./expense-notifications.js";
import { createLinkEligibility } from "./discord-link-eligibility.js";
import { postponeDiscord } from "./notification-store.js";
import { processHouseholdCommands } from "./households.js";
import { processExpenseQuestion } from "./expense-questions.js";
import { handleInteraction } from "./discord-interactions.js";
import { withSyncGate } from "./sync-gate.js";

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
  fetch: handleInteraction,
  async scheduled(controller, env) {
    if (env.SYNC_ENABLED === "false") return;
    const now = controller?.scheduledTime ?? Date.now();
    try {
      const questionClient = await withSyncGate(env.DB, env.DISCORD_CHANNEL_ID?.trim() ?? "", false, async () => {
        const synced = await syncDiscord(env, now, { notifications: true });
        if (!synced) return;
        if (synced.readyForReport) {
          try {
            await processHouseholdCommands(env.DB, synced.client.channel, Math.max(Date.now(), now), createLinkEligibility(env));
          } catch (error) {
            if (error.status !== 429) throw error;
            await postponeDiscord(env.DB, synced.client.channel, Math.max(Date.now(), now) + error.retryAfterMs);
            return;
          }
        }
        const idle = await sendExpenseNotifications(env, synced.client, now, synced.readyForReport);
        if (synced.readyForReport && idle) return synced.client;
      });
      if (questionClient) {
        try {
          await processExpenseQuestion(env, questionClient, now);
        } catch {
          console.warn("質問処理を完了できませんでした。次回以降の定期処理で再開します。");
        }
      }
    } catch (error) {
      if (error instanceof DiscordError) throw error;
      // D1 and platform errors can include private input. Report no cause or payload.
      throw new Error("定期処理に失敗しました。バインディング、マイグレーション、D1 の使用量を確認してください。");
    }
  }
};
