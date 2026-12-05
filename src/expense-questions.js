import { DiscordError } from "./discord.js";
import { createDiscordOutput } from "./discord-output.js";
import { answerExpenseQuestion } from "./expense-question-answer.js";
import { postponeDiscord } from "./notification-store.js";
import { blockAiDay, claimQuestion, finishQuestion, reserveAiCall, saveQuestionAnswer } from "./question-store.js";
import { clarifyQuestion, defaultAiModel, interpretQuestion, InvalidIntent } from "./question-intent.js";

const unavailable = "質問を処理できませんでした。時間をおいて新しい投稿でお試しください。";
const quotaReached = "AI質問の利用上限に達しました。次回のリセット（日本時間9時）以降にお試しください。";
const maxReplyAttempts = 3;

function dailyLimit(configured) {
  if (configured === undefined) return 20;
  const value = Number(configured);
  return Number.isInteger(value) && value >= 0 && value <= 100 ? value : 0;
}

function quotaError(error) {
  return Number(error?.code ?? error?.errors?.[0]?.code) === 3036
    || /\b3036\b|daily free allocation/i.test(error?.message ?? "");
}

async function prepareAnswer(env, job, now) {
  if (job.question === null) return { answer: clarifyQuestion, issue: "input" };
  if (typeof env.AI?.run !== "function") return { answer: unavailable, issue: "unavailable" };
  const limit = dailyLimit(env.AI_DAILY_LIMIT);
  if (limit === 0) return { answer: unavailable, issue: "disabled" };
  const day = new Date(now).toISOString().slice(0, 10);
  if (!await reserveAiCall(env.DB, day, limit)) {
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
    const result = await prepareAnswer(env, job, clock());
    job = await saveQuestionAnswer(db, job, result, clock());
    if (!job) return;
  }
  if (job.reply_attempts > maxReplyAttempts) {
    await finishQuestion(db, job, { state: "failed", issue: "reply_limit" });
    return;
  }
  let messageId;
  try {
    messageId = await createDiscordOutput(env).reply(job.message_id, { content: job.answer }, `question:${job.message_id}`);
  } catch (error) {
    const status = error instanceof DiscordError ? error.status : undefined;
    const temporary = !status || status === 408 || status === 429 || status >= 500;
    const retryAt = clock() + (status === 429 ? error.retryAfterMs : 60_000 * job.reply_attempts);
    if (status === 429) await postponeDiscord(db, client.channel, retryAt);
    await finishQuestion(db, job, { state: temporary && job.reply_attempts < maxReplyAttempts ? "ready" : "failed",
      retryAt, issue: status ? `HTTP ${status}` : "delivery_unavailable" });
    return;
  }
  await finishQuestion(db, job, { state: "sent", messageId });
}
