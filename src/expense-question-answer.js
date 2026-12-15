import { householdScope } from "./households.js";
import { escapeDiscordText } from "./discord-output.js";
import { compareTotals, getExpenseSummary, lastDayOfMonth, rankExpenseItems, remainingToExceed, shiftMonth } from "./expense-reports.js";
import { clarifyQuestion, InvalidIntent } from "./question-intent.js";

const tokyoDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit"
});
const yenFormat = new Intl.NumberFormat("ja-JP");
const percentFormat = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
const yen = total => `${yenFormat.format(total)}円`;
const signedYen = amount => `${amount > 0 ? "+" : ""}${yen(amount)}`;
const noData = "該当する出費データはありません（合計0円）。";

export function dateRange(period, day) {
  const month = day.slice(0, 7);
  const year = Number(day.slice(0, 4));
  if (typeof period === "object") {
    if (period.to > day) throw new InvalidIntent();
    return { ...period, incomplete: period.to === day };
  }
  switch (period) {
    case "this_month": return { from: `${month}-01`, to: day, incomplete: true };
    case "last_month": {
      const previous = shiftMonth(month, -1);
      return { from: `${previous}-01`, to: lastDayOfMonth(previous) };
    }
    case "this_year": return { from: `${year}-01-01`, to: day, incomplete: true };
    case "last_year": return { from: `${year - 1}-01-01`, to: `${year - 1}-12-31` };
    case "recent_3": return { from: `${shiftMonth(month, -2)}-01`, to: day, incomplete: true };
    case "prior_3": return { from: `${shiftMonth(month, -5)}-01`, to: lastDayOfMonth(shiftMonth(month, -3)) };
    case "all": return { to: day, incomplete: true };
    default: throw new InvalidIntent();
  }
}

function rangeLabel({ from, to }) {
  return from ? `${from}〜${to}` : `全期間（${to}まで）`;
}

function monthlyRows(range, rows, order, limit) {
  const totals = new Map(rows.map(row => [row.month, row.total]));
  const last = range.to.slice(0, 7);
  const months = [];
  for (let month = range.from.slice(0, 7); month <= last; month = shiftMonth(month, 1)) {
    months.push(month);
  }
  if (order === "desc") months.reverse();
  return months.slice(0, limit).map(month => `・${month} ${yen(totals.get(month) ?? 0)}`);
}

function sortedTotals(rows, order, limit) {
  const direction = order === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => direction * (a.total - b.total)).slice(0, limit);
}

function filterLabel({ item, category, minAmount, maxAmount }) {
  const labels = [];
  if (item) labels.push(`品目「${escapeDiscordText(item)}」`);
  if (category) labels.push(category);
  if (minAmount !== undefined) labels.push(`${yen(minAmount)}以上`);
  if (maxAmount !== undefined) labels.push(`${yen(maxAmount)}以下`);
  return labels.length ? `｜${labels.join("・")}` : "";
}

function compareCategories(current, previous, intent) {
  const previousTotals = new Map(previous.byCategory.map(row => [row.category, row.total]));
  const changes = current.byCategory.map(({ category, total }) => ({
    category, total: compareTotals(total, previousTotals.get(category) ?? 0).difference
  })).filter(row => row.total > 0);
  return sortedTotals(changes, intent.order, intent.limit ?? 12).map(row => `・${row.category} ${signedYen(row.total)}`);
}

async function answerComparison(db, intent, filters, range, day, current) {
  const baseline = dateRange(intent.comparison, day);
  if (range.from <= baseline.to && baseline.from <= range.to) throw new InvalidIntent();
  const previous = await getExpenseSummary(db, { ...filters, ...baseline });
  const context = `対象 ${rangeLabel(range)} ／ 基準 ${rangeLabel(baseline)}${filterLabel(filters)}`;
  const partial = Boolean(range.incomplete) !== Boolean(baseline.incomplete)
    ? "\n集計途中の期間は質問投稿日まで、終了済みの期間は期間全体で比較しています。" : "";
  if (previous.byMonth.length === 0) return `${context}\n比較不可（基準期間に出費データがありません）。${partial}`;
  const currentLabel = `${yen(current.total)}${current.byMonth.length ? "" : "（記録なし）"}`;
  if (intent.operation === "remaining") {
    const remaining = remainingToExceed(current.total, previous.total);
    const result = remaining === 0n ? "すでに先月の合計を超えています。" : `あと${yen(remaining)}使うと先月を超えます。`;
    return `${context}\n今月 ${currentLabel}｜先月 ${yen(previous.total)}\n${result}${partial}`;
  }
  if (intent.operation === "category_increase") {
    const changes = compareCategories(current, previous, intent);
    return [context, ...(changes.length ? changes : ["基準期間より増えたカテゴリはありません。"])].join("\n") + partial;
  }
  const { difference, changePercent } = compareTotals(current.total, previous.total);
  const change = changePercent === null ? "比較不可（基準0円）" : `${percentFormat.format(changePercent)}%`;
  return `${context}\n対象 ${currentLabel}｜基準 ${yen(previous.total)}\n差額 ${signedYen(difference)}｜増減率 ${change}${partial}`;
}

export async function answerExpenseQuestion(db, intent, job) {
  if (intent.operation === "clarify") return clarifyQuestion;
  const day = tokyoDate.format(job.posted_at);
  const range = dateRange(intent.period, day);
  // Scope comes exclusively from the accepted Discord message.
  const userIds = job.household_members ? JSON.parse(job.household_members)
    : (await householdScope(db, job.channel_id, job.user_id)).users;
  const filters = { item: intent.item, category: intent.category, minAmount: intent.minAmount,
    maxAmount: intent.maxAmount, userIds, channelId: job.channel_id };
  const heading = `${rangeLabel(range)}${filterLabel(filters)}`;
  const selection = { ...filters, ...range };
  if (intent.operation === "top_item") {
    const rows = await rankExpenseItems(db, selection, { order: intent.order, limit: intent.limit ?? 1 });
    const items = rows.map(row => `・${escapeDiscordText(row.item.slice(0, 60))} ${yen(row.total)}`);
    return `${heading}\n${items.length ? items.join("\n") : noData}`;
  }
  const current = await getExpenseSummary(db, selection);
  if (intent.comparison !== undefined) return answerComparison(db, intent, filters, range, day, current);
  if (current.byMonth.length === 0) return `${heading}\n${noData}`;
  let details = [];
  if (intent.operation === "monthly") details = monthlyRows(range, current.byMonth, intent.order, intent.limit ?? 12);
  if (intent.operation === "top_month") {
    details = sortedTotals(current.byMonth, intent.order, intent.limit ?? 1).map(row => `・${row.month} ${yen(row.total)}`);
  }
  if (intent.operation === "breakdown") {
    details = sortedTotals(current.byCategory, intent.order, intent.limit ?? 12).map(row => `・${row.category} ${yen(row.total)}`);
  }
  const partial = (intent.operation === "monthly" || intent.operation === "top_month")
    && range.incomplete && range.from.slice(0, 7) !== range.to.slice(0, 7)
    ? "\n質問の当月は投稿日までの集計です。" : "";
  return [heading, `合計 ${yen(current.total)}`, ...details].join("\n") + partial;
}
