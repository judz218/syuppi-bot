import { DiscordError, retryableDiscordStatus } from "./discord.js";
import { createDiscordOutput } from "./discord-output.js";
import { householdScope } from "./households.js";
import { answerExpenseQuestion } from "./expense-question-answer.js";
import { postponeDiscord } from "./notification-store.js";
import { blockAiDay, claimQuestion, finishQuestion, reserveAiCall, saveQuestionAnswer } from "./question-store.js";
import { clarifyQuestion, defaultAiModel, interpretQuestion, InvalidIntent } from "./question-intent.js";

const unavailable = "質問を処理できませんでした。時間をおいて新しい投稿でお試しください。";
const quotaReached = "AI質問の利用上限に達しました。次回のリセット（日本時間9時）以降にお試しください。";
const maxReplyAttempts = 3;

function dailyLimit(configured, fallback) {
  if (configured === undefined) return fallback;
  const value = Number(configured);
  return Number.isInteger(value) && value >= 0 && value <= 100 ? value : 0;
}

function quotaError(error) {
  return Number(error?.code ?? error?.errors?.[0]?.code) === 3036
    || /\b3036\b|daily free allocation/i.test(error?.message ?? "");
}

export async function prepareAnswer(env, job, now) {
  const limit = dailyLimit(env.AI_DAILY_LIMIT, 0);
  const groupLimit = dailyLimit(env.AI_GROUP_DAILY_LIMIT, 5);
  if (!limit || !groupLimit) {
    return { answer: "AI質問は無効です。集計には `/total` `/breakdown` `/compare` `/ranking` `/history` `/search` を使えます。", issue: "disabled" };
  }
  if (job.question === null) return { answer: clarifyQuestion, issue: "input" };
  if (typeof env.AI?.run !== "function") return { answer: unavailable, issue: "unavailable" };
  const day = new Date(now).toISOString().slice(0, 10);
  if (!await reserveAiCall(env.DB, day, limit, groupLimit, job.channel_id, job.user_id)) {
    return { answer: quotaReached, issue: "quota" };
  }
  const model = env.AI_MODEL?.trim() || defaultAiModel;
  try {
    const intent = await interpretQuestion(env.AI, model, job.question);
    const answer = await answerExpenseQuestion(env.DB, intent, job);
    return { answer: answer.length <= 2000 ? answer : clarifyQuestion };
  } catch (error) {
    if (error instanceof InvalidIntent) return { answer: clarifyQuestion, issue: "intent" };
    if (quotaError(error)) {
      await blockAiDay(env.DB, day);
      return { answer: quotaReached, issue: "quota" };
    }
    return { answer: unavailable, issue: "unavailable" };
  }
}

export async function processExpenseQuestion(env, client, now) {
  const db = env.DB;
  const clock = () => Math.max(Date.now(), now);
  let job = await claimQuestion(db, client, clock(), unavailable);
  if (!job) return;
  if (job.state === "interpreting") {
    const scope = await householdScope(db, job.channel_id, job.user_id);
    job.household_members = JSON.stringify(scope.users);
    const result = await prepareAnswer(env, job, clock());
    job = await saveQuestionAnswer(db, job, result, clock());
    if (!job) return;
  }
  if (job.reply_attempts > maxReplyAttempts) {
    await finishQuestion(db, job, { state: "failed", issue: "reply_limit" });
    return;
  }
  const scope = await householdScope(db, job.channel_id, job.user_id);
  if (job.household_members !== JSON.stringify(scope.users) && !job.interpretation_issue) {
    await finishQuestion(db, job, { state: "failed", issue: "household_changed" });
    return;
  }
  let messageId;
  try {
    messageId = await createDiscordOutput(env).reply(job.message_id, { content: job.answer }, `question:${job.message_id}`);
  } catch (error) {
    const status = error instanceof DiscordError ? error.status : undefined;
    const temporary = retryableDiscordStatus(status);
    const retryAt = clock() + (status === 429 ? error.retryAfterMs : 60_000 * job.reply_attempts);
    if (status === 429) await postponeDiscord(db, client.channel, retryAt);
    await finishQuestion(db, job, { state: temporary && job.reply_attempts < maxReplyAttempts ? "ready" : "failed",
      retryAt, issue: status ? `HTTP ${status}` : "delivery_unavailable" });
    return;
  }
  await finishQuestion(db, job, { state: "sent", messageId });
}
