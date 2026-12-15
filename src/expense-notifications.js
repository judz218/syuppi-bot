import { accountList, householdHelp, householdScope } from "./households.js";
import { createDiscordOutput, escapeDiscordText } from "./discord-output.js";
import { DiscordError, retryableDiscordStatus } from "./discord.js";
import { compareMonthBreakdown, getMonthBreakdown, lastDayOfMonth, shiftMonth } from "./expense-reports.js";
import { claimNotice, finishNotice, postponeDiscord, queueMonthlyReports, queueOverage, registrationIsCurrent, reserveHouseholdNotice } from "./notification-store.js";

const yenFormat = new Intl.NumberFormat("ja-JP");
const percentFormat = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
const tokyoDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit"
});
const yen = amount => `${yenFormat.format(amount)}円`;
const signedYen = amount => `${amount > 0 ? "+" : ""}${yen(amount)}`;
const percent = change => change === null ? "比較不可" : `${percentFormat.format(change)}%`;
const maxAttempts = 6;
const recheckMonthly = Symbol("recheck monthly report");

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
    description: `出費合計 **${yen(comparison.currentTotal)}**（代表 <@${userId}>）`,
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
  if (job.notice_key.startsWith("command:")) {
    let { help, commandReply, accounts, invite, interaction } = JSON.parse(job.payload);
    if (help) return output.reply(job.message_id, householdHelp, job.notice_key);
    if (invite) {
      const request = await db.prepare(`
        SELECT recipient FROM household_requests WHERE channel_id = ? AND requester = ?
          AND request_message_id = ? AND expires_at > ?
      `).bind(job.channel_id, job.user_id, job.message_id, now).first();
      if (!request) return null;
      if (interaction) return output.sendMessage({ content: commandReply, notifyUser: request.recipient }, job.notice_key);
    }
    if (accounts) commandReply = await accountList(db, job.channel_id, job.user_id);
    const message = commandReply.length <= 2000 ? { content: commandReply }
      : { content: "紐づけ済みアカウントの一覧を添付しました。", attachment: commandReply };
    return output.reply(job.message_id, message, job.notice_key);
  }
  const householdNotice = job.kind === "monthly" || job.kind === "overage";
  const groupKey = householdNotice ? job.notice_key.split(":")[2] : null;
  let household;
  if (groupKey?.startsWith("g")) {
    const group = groupKey.slice(1);
    const { results } = await db.prepare(`
      SELECT user_id FROM household_members WHERE channel_id = ? AND group_id = ? ORDER BY user_id
    `).bind(job.channel_id, group).all();
    if (!results.length) return job.kind === "monthly" ? recheckMonthly : null;
    household = { group, users: results.map(row => row.user_id) };
  } else {
    household = await householdScope(db, job.channel_id, job.user_id);
    if (householdNotice && household.group) return job.kind === "monthly" ? recheckMonthly : null;
  }
  const scope = { channelId: job.channel_id, userIds: household.users };
  const reserve = () => reserveHouseholdNotice(db, job, household.group, household.users);
  const representative = household.users[0];
  if (job.kind === "monthly") {
    const months = Array.from({ length: 6 }, (_, index) => shiftMonth(job.month, index - 5));
    const totals = await getMonthBreakdown(db, months, scope);
    if (!totals.has(job.month) && !totals.has(shiftMonth(job.month, -1))) return recheckMonthly;
    if (!await reserve()) return null;
    return output.sendMessage(monthlyEmbed(totals, months, job.month, representative), job.notice_key);
  }
  if (job.kind === "overage") {
    if (job.month !== month) return null;
    const totals = await getMonthBreakdown(db, [previous, month], scope);
    const comparison = compareMonthBreakdown(totals, month, previous);
    if (!comparison.previousHasData || !comparison.exceedsPrevious) return null;
    if (!await reserve()) return null;
    return output.sendMessage(overageContent(comparison, day, representative), job.notice_key);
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
  const latest = await householdScope(db, job.channel_id, job.user_id);
  if (JSON.stringify(latest.users) !== JSON.stringify(household.users)) throw new Error("Household changed during aggregation");
  return output.reply(job.message_id, registrationContent(lines, touchedMonths, totals, edited), job.notice_key);
}

export async function sendExpenseNotifications(env, client, now, readyForReport, noticeKey = null) {
  const db = env.DB;
  const day = tokyoDate.format(now);
  if (readyForReport) {
    const month = shiftMonth(day.slice(0, 7), -1);
    await queueMonthlyReports(db, client.channel, month, `${shiftMonth(month, -1)}-01`, lastDayOfMonth(month), now);
  }
  const output = createDiscordOutput(env);

  // Bound both fetches and D1 calls across notification and synchronization work.
  for (let index = 0; index < (noticeKey ? 1 : 2); index++) {
    const job = await claimNotice(db, client.channel, Math.max(Date.now(), now), noticeKey);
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
    const shouldRecheck = messageId === recheckMonthly;
    await finishNotice(db, job, { state: messageId && !shouldRecheck ? "sent" : "skipped",
      now: Math.max(Date.now(), now), messageId: shouldRecheck ? null : messageId,
      error: shouldRecheck ? "monthly_eligibility_changed" : null });
  }
  return false;
}
