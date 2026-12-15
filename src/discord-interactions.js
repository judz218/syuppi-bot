import { categoryAliases, defaultCategory } from "./categories.js";
import { discordApi, validId } from "./discord.js";
import { messageLinkId, refreshExpense, syncDiscord } from "./discord-sync.js";
import { createLinkEligibility } from "./discord-link-eligibility.js";
import { slashReport } from "./slash-reports.js";
import { sendExpenseNotifications } from "./expense-notifications.js";
import { prepareAnswer } from "./expense-questions.js";
import { householdHelp, householdScope, processHouseholdInteraction } from "./households.js";
import { reportCommands, slashCommands } from "./slash-commands.js";
import { withSyncGate } from "./sync-gate.js";
import { questionText } from "./question-intent.js";
import { postponeDiscord } from "./notification-store.js";

const encoder = new TextEncoder();
const ephemeral = 64;
const replayWindow = 300_000;
const maxBodySize = 65_536;
const noMentions = { parse: [] };
const failure = "コマンドを完了できませんでした。時間をおいてお試しください。";
const commandsByName = new Map(slashCommands.map(command => [command.name, command]));
const hexBytes = value => Uint8Array.from(value.match(/../g), byte => Number.parseInt(byte, 16));
const reply = message => Response.json({ type: 4, data: {
  ...(typeof message === "string" ? { content: message } : message),
  flags: ephemeral, allowed_mentions: noMentions
} });

async function signedBody(request, publicKey) {
  const timestamp = request.headers.get("X-Signature-Timestamp") ?? "";
  const signature = request.headers.get("X-Signature-Ed25519") ?? "";
  const signedAt = Number(timestamp) * 1000;
  if (!/^[a-f0-9]{64}$/i.test(publicKey) || !/^[a-f0-9]{128}$/i.test(signature)
    || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() - signedAt) >= replayWindow) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(maxBodySize + timestamp.length);
  let size = encoder.encodeInto(timestamp, bytes).written;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  const key = await crypto.subtle.importKey("raw", hexBytes(publicKey), "Ed25519", false, ["verify"]);
  if (!await crypto.subtle.verify("Ed25519", key, hexBytes(signature), bytes.subarray(0, size))) return null;
  return { body: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(timestamp.length, size)),
    expiresAt: signedAt + replayWindow };
}

function allowedMember(interaction) {
  const member = interaction.member;
  if (!validId(member?.user?.id) || member.user.bot || member.user.system || member.pending
    || Date.parse(member.communication_disabled_until) > Date.now()
    || !/^\d{1,20}$/.test(member.permissions ?? "")) return false;
  const permissions = BigInt(member.permissions);
  const send = [10, 11, 12].includes(interaction.channel?.type) ? 1n << 38n : 1n << 11n;
  const required = (1n << 10n) | send;
  return Boolean(permissions & (1n << 3n)) || (permissions & required) === required;
}

function commandArgument(data) {
  const command = commandsByName.get(data?.name);
  if (!command || data.type !== 1) return null;
  const options = data.options ?? [];
  if (!Array.isArray(options)) return null;
  const args = Object.create(null);
  for (const option of options) {
    const expected = command.options?.find(field => field.name === option?.name);
    if (!expected || option.type !== expected.type || option.name in args) return null;
    const { value, type } = option;
    if (type === 6 && !validId(value)) return null;
    if (type === 3 && (typeof value !== "string" || !value.trim() || (expected.max_length && value.length > expected.max_length))) return null;
    if (type === 4 && (!Number.isInteger(value) || value < expected.min_value || value > expected.max_value)) return null;
    if (expected.choices && !expected.choices.some(choice => choice.value === value)) return null;
    args[option.name] = value;
  }
  if (command.options?.some(field => field.required && !(field.name in args))) return null;
  return args;
}

async function runCommand(env, interaction, argument) {
  const { id, data: { name }, member: { user } } = interaction;
  const channel = env.DISCORD_CHANNEL_ID.trim();
  const now = Date.now();
  if (name === "sync" || name === "refresh") {
    const target = name === "refresh" ? messageLinkId(argument.link, env.DISCORD_GUILD_ID.trim(), channel) : null;
    if (name === "refresh" && !target) return "このチャンネルのDiscordメッセージリンクを指定してください。";
    const result = await withSyncGate(env.DB, channel, true, async () => {
      if (target) return refreshExpense(env, user.id, target, now);
      const synced = await syncDiscord(env, now, { notifications: true, review: "recent" });
      if (!synced) return "Discord API の取得制限中です。時間をおいてお試しください。";
      await sendExpenseNotifications(env, synced.client, now, false);
      const status = synced.readyForReport ? "新着の同期が完了しました。" : "新着を1ページ取得しました。続きは定期同期で確認します。";
      return status + "直近24時間の再確認は" + synced.reviewed + "件です。";
    });
    return result || "同期中、または前回の手動同期から60秒以内です。時間をおいてお試しください。";
  }
  const postedAt = Number(BigInt(id) >> 22n) + 1_420_070_400_000;
  const job = { id, channel_id: channel, user_id: user.id, posted_at: postedAt };
  if (name === "ask" || reportCommands.some(command => command.name === name)) {
    const members = async () => JSON.stringify((await householdScope(env.DB, channel, user.id)).users);
    job.household_members = await members();
    const result = name === "ask"
      ? await prepareAnswer(env, { ...job, question: questionText(`?${argument.question}`, env.DISCORD_BOT_TOKEN?.trim()) }, now)
      : { answer: await slashReport(env.DB, name, argument, job) };
    return result.issue || job.household_members === await members() ? result.answer
      : "紐づけが変更されました。もう一度お試しください。";
  }
  try {
    const result = await processHouseholdInteraction(env.DB, { ...job, operation: name, target_id: argument.user ?? null },
      now, name === "link" ? createLinkEligibility(env) : null);
    if (!result.invite) return result.commandReply;
    await sendExpenseNotifications(env, { channel }, now, false, `command:${id}`);
    return "紐づけ申請を登録しました。相手が承認できるよう、チャンネルに共有範囲を案内します。";
  } catch (error) {
    if (error.status !== 429) throw error;
    await postponeDiscord(env.DB, channel, Date.now() + error.retryAfterMs);
    return "Discord API の利用制限中です。時間をおいてお試しください。";
  }
}

async function completeInteraction(env, interaction, argument, expiresAt) {
  let content;
  try {
    const [, receipt] = await env.DB.batch([
      env.DB.prepare("DELETE FROM discord_interaction_receipts WHERE expires_at <= ?").bind(Date.now()),
      env.DB.prepare("INSERT OR IGNORE INTO discord_interaction_receipts VALUES (?, ?)").bind(interaction.id, expiresAt)
    ]);
    if (receipt.meta.changes !== 1) return;
    content = await runCommand(env, interaction, argument);
  } catch {
    console.warn("スラッシュコマンド処理に失敗しました。");
    content = failure;
  }
  const url = `${discordApi}/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
  const message = { content: typeof content === "string" ? content : content.content, allowed_mentions: noMentions };
  const options = { method: "PATCH", redirect: "error" };
  if (content.attachment || message.content.length > 2000) {
    const filename = interaction.data.name === "accounts" ? "accounts.txt" : "expenses.txt";
    if (!content.attachment) message.content = "回答を添付しました。";
    message.attachments = [{ id: 0, filename }];
    options.body = new FormData();
    options.body.set("payload_json", JSON.stringify(message));
    options.body.set("files[0]", new Blob([content.attachment ?? content], { type: "text/plain;charset=UTF-8" }), filename);
  } else {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(message);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(4_000) }).catch(() => null);
    if (response?.ok) return;
    if (response && response.status < 500 && response.status !== 404) break;
    // A background task may reach Discord before the HTTP acknowledgement is processed.
    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 350));
  }
  console.warn("スラッシュコマンドの返信を送信できませんでした。");
}

export async function handleInteraction(request, env, ctx) {
  const publicKey = env.DISCORD_PUBLIC_KEY?.trim();
  const app = env.DISCORD_APPLICATION_ID?.trim();
  if (new URL(request.url).pathname !== "/interactions" || !publicKey || !validId(app)) {
    return new Response(null, { status: 404 });
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const signed = await signedBody(request, publicKey).catch(() => null);
  if (!signed) return new Response(null, { status: 401 });
  let interaction;
  try {
    interaction = JSON.parse(signed.body);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (interaction?.application_id !== app) return new Response(null, { status: 401 });
  if (interaction.type === 1) return Response.json({ type: 1 });
  if (interaction.type !== 2 || !validId(interaction.id) || !/^[\w.-]{1,512}$/.test(interaction.token ?? "")) {
    return new Response(null, { status: 400 });
  }
  const channel = env.DISCORD_CHANNEL_ID?.trim();
  const guild = env.DISCORD_GUILD_ID?.trim();
  if (!validId(channel) || !validId(guild) || interaction.guild_id !== guild
    || (interaction.channel?.id ?? interaction.channel_id) !== channel || !allowedMember(interaction)) {
    return reply("このコマンドは設定されたサーバー・チャンネルの投稿可能なメンバーが利用できます。");
  }
  if (env.SYNC_ENABLED === "false") return reply("現在はメンテナンス中です。");
  const argument = commandArgument(interaction.data);
  if (!argument) return reply("コマンドと入力欄を確認してください。使い方は /help で確認できます。");
  if (interaction.data.name === "help") return reply(householdHelp);
  if (interaction.data.name === "categories") {
    const rows = Object.entries(categoryAliases).map(([name, aliases]) =>
      aliases.length ? `${name}（別名：${aliases.join("、")}）` : name
    );
    return reply([...rows, "", `カテゴリを省略すると「${defaultCategory}」になります。`].join("\n"));
  }
  ctx.waitUntil(completeInteraction(env, interaction, argument, signed.expiresAt));
  return Response.json({ type: 5, data: { flags: ephemeral } });
}
