import { createDiscordOutput, escapeDiscordText } from "./discord-output.js";
import { DiscordError, retryableDiscordStatus } from "./discord.js";
import { compareMonthBreakdown, getMonthBreakdown, lastDayOfMonth, shiftMonth } from "./expense-reports.js";
import { claimNotice, finishNotice, postponeDiscord, queueMonthlyReports, queueOverage, registrationIsCurrent } from "./notification-store.js";

const yenFormat = new Intl.NumberFormat("ja-JP");
const percentFormat = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
const tokyoDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit"
});
const yen = amount => `${yenFormat.format(amount)}円`;
const signedYen = amount => `${amount > 0 ? "+" : ""}${yen(amount)}`;
const percent = change => change === null ? "比較不可" : `${percentFormat.format(change)}%`;
const maxAttempts = 6;

function registrationContent(lines, touchedMonths, totals, edited) {
  const title = edited || lines.length === 0 ? "出費を修正しました" : "出費を登録しました";
  const items = lines.map(line => {
    const month = line.expenseDate.slice(0, 7);
    const categoryTotal = line.categorySpecified
      ? `（${month}の${line.category}累計 ${yen(totals.get(month)?.categories.get(line.category) ?? 0)}）`
      : "";
    return `・${line.expenseDate}｜${escapeDiscordText(line.item)}｜${line.category}｜${yen(line.amount)}${categoryTotal}`;
  });
  const monthlyTotals = touchedMonths.map(month => `${month}の累計 ${yen(totals.get(month)?.total ?? 0)}`);
  const content = [title, ...(items.length ? items : ["この投稿の出費は取り消されました。"]), "", ...monthlyTotals].join("\n");
  return content.length <= 2000 ? { content } : { content: `${title}。明細と月別累計を添付しました。`, attachment: content };
}

function overageContent(comparison, day, userId) {
  const remainingDays = Number(lastDayOfMonth(comparison.month).slice(-2)) - Number(day.slice(-2));
  return { content: [
    `<@${userId}> ${comparison.month}の出費が前月合計を超えました。`,
    `今月 ${yen(comparison.currentTotal)}｜前月 ${yen(comparison.previousTotal)}`,
    `超過額 ${yen(comparison.difference)}｜増減率 ${percent(comparison.changePercent)}`,
    `月末まであと ${remainingDays} 日`
  ].join("\n") };
}

function monthlyEmbed(totals, months, month, userId) {
  const comparison = compareMonthBreakdown(totals, month, shiftMonth(month, -1));
  const categoryTotals = comparison.byCategory.filter(row => row.currentTotal > 0)
    .map(row => `${row.category} ${yen(row.currentTotal)}`).join("\n");
  const categoryComparison = comparison.byCategory.map(row =>
    `${row.category} ${yen(row.previousTotal)} → ${yen(row.currentTotal)}（${signedYen(row.difference)}、${percent(row.changePercent)}）`
  ).join("\n");
  return { embeds: [{
    title: `${month} 月末出費レポート`,
    description: `<@${userId}> の出費合計 **${yen(comparison.currentTotal)}**`,
    fields: [
      { name: "前月との差額と増減率", value: comparison.previousHasData
        ? `${signedYen(comparison.difference)}（${percent(comparison.changePercent)}）` : "比較不可（前月データなし）" },
      { name: "カテゴリ別合計", value: categoryTotals || "出費なし" },
      { name: "カテゴリ別前月比較", value: comparison.previousHasData
        ? categoryComparison : "比較不可（前月データなし）" },
      { name: "過去6か月の出費推移", value: months.map(key => `${key}  ${yen(totals.get(key)?.total ?? 0)}`).join("\n") }
    ]
  }] };
}

async function deliver(db, output, job, day, now) {
  const month = day.slice(0, 7);
  const previous = shiftMonth(month, -1);
  const scope = { channelId: job.channel_id, userId: job.user_id };
  if (job.kind === "monthly") {
    const months = Array.from({ length: 6 }, (_, index) => shiftMonth(job.month, index - 5));
    const totals = await getMonthBreakdown(db, months, scope);
    return output.sendMessage(monthlyEmbed(totals, months, job.month, job.user_id), job.notice_key);
  }
  if (job.kind === "overage") {
    if (job.month !== month) return null;
    const totals = await getMonthBreakdown(db, [previous, month], scope);
    const comparison = compareMonthBreakdown(totals, month, previous);
    if (!comparison.previousHasData || !comparison.exceedsPrevious) return null;
    return output.sendMessage(overageContent(comparison, day, job.user_id), job.notice_key);
  }

  const { lines = [], previousMonths, edited } = JSON.parse(job.payload);
  const touchedMonths = [...new Set([...previousMonths, ...lines.map(line => line.expenseDate.slice(0, 7))])].sort();
  const checkOverage = touchedMonths.includes(month) || touchedMonths.includes(previous);
  if (job.kind === "overage_check" && !checkOverage) return null;
  const totals = await getMonthBreakdown(db, checkOverage ? [...touchedMonths, previous, month] : touchedMonths, scope);
  if (checkOverage) {
    const comparison = compareMonthBreakdown(totals, month, previous);
    if (comparison.previousHasData && comparison.exceedsPrevious) await queueOverage(db, job, month, now);
  }
  if (job.kind === "overage_check" || !await registrationIsCurrent(db, job)) return null;
  return output.reply(job.message_id, registrationContent(lines, touchedMonths, totals, edited), job.notice_key);
}

export async function sendExpenseNotifications(env, client, now, readyForReport) {
  const db = env.DB;
  const day = tokyoDate.format(now);
  if (readyForReport) await queueMonthlyReports(db, client.channel, client.users, shiftMonth(day.slice(0, 7), -1), now);
  const output = createDiscordOutput(env);

  // Bound both fetches and D1 calls across notification and synchronization work.
  for (let index = 0; index < 2; index++) {
    const job = await claimNotice(db, client.channel, client.users, Math.max(Date.now(), now));
    if (!job) return index === 0;
    if (job.attempts > maxAttempts) {
      await finishNotice(db, job, { state: "failed", now, error: "送信試行上限" });
      continue;
    }
    let messageId;
    try {
      messageId = await deliver(db, output, job, day, now);
    } catch (error) {
      const discordError = error instanceof DiscordError;
      const status = discordError ? error.status : undefined;
      const rateLimited = status === 429;
      const permissions = status === 401 || status === 403;
      const retry = job.attempts < maxAttempts && (retryableDiscordStatus(status) || permissions);
      const delay = rateLimited ? error.retryAfterMs : permissions ? 3_600_000 : Math.min(3_600_000, 30_000 * 2 ** job.attempts);
      const retryAt = Math.max(Date.now(), now) + delay;
      if (rateLimited) await postponeDiscord(db, client.channel, retryAt);
      await finishNotice(db, job, { state: retry ? "retry" : "failed", now, retryAt,
        error: discordError ? error.message : "通知の集計またはキュー処理に失敗しました。" });
      if (rateLimited || permissions) return false;
      continue;
    }
    await finishNotice(db, job, { state: messageId ? "sent" : "skipped", now: Math.max(Date.now(), now), messageId });
  }
  return false;
}
