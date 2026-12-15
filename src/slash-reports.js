import { escapeDiscordText } from "./discord-output.js";
import { dateRange } from "./expense-question-answer.js";
import { compareTotals, getExpenseSummary, rankExpenseItems, searchExpenses, shiftMonth } from "./expense-reports.js";

const tokyo = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" });
const yen = value => value.toLocaleString("ja-JP") + "円";
const percent = value => value.toLocaleString("ja-JP", { maximumFractionDigits: 1 }) + "%";
const noData = "該当する出費はありません。";

function compareMonths(rows, month, base) {
  const amounts = new Map(rows.map(row => [row.month, row.total]));
  const label = key => amounts.has(key) ? "**" + yen(amounts.get(key)) + "**" : "データなし";
  const lines = [month + "　" + label(month), base + "　" + label(base)];
  if (!amounts.has(month) || !amounts.has(base)) return [...lines, "比較できません。"].join("\n");
  const { difference, changePercent } = compareTotals(amounts.get(month), amounts.get(base));
  const rate = changePercent === null ? "比較不可" : (changePercent > 0 ? "+" : "") + percent(changePercent);
  lines.push("差額 " + (difference > 0 ? "+" : "") + yen(difference) + "　増減率 " + rate);
  return lines.join("\n");
}

function details({ rows, count, total }) {
  const summary = count.toLocaleString("ja-JP") + "件　合計 **" + yen(total) + "**";
  if (!count) return noData + "\n" + summary;
  const line = (row, item) => [row.day, item, row.category, yen(row.amount)].join("　");
  const preview = rows.slice(0, 10).map(row => line(row, escapeDiscordText(row.item)));
  const content = [summary, ...preview].join("\n");
  if (count <= 10 && content.length <= 2000) return content;
  const note = count > rows.length ? "新しい順に" + rows.length + "件を添付しました。" : "全明細を添付しました。";
  const withNote = [summary, note, ...preview].join("\n");
  return {
    content: withNote.length <= 2000 ? withNote : summary + "\n" + note,
    attachment: rows.map(row => line(row, row.item)).join("\n")
  };
}

export async function slashReport(db, name, options, job) {
  const day = tokyo.format(job.posted_at);
  const current = day.slice(0, 7);
  const scope = { channelId: job.channel_id, userIds: JSON.parse(job.household_members), category: options.category };
  if (name === "compare") {
    const month = options.month ?? current;
    const valid = key => /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(key) && key <= current;
    if (!valid(month) || (options.base && !valid(options.base))) return "今月以前の月を YYYY-MM で指定してください。";
    const base = options.base ?? shiftMonth(month, -1);
    if (base === month) return "異なる2か月を指定してください。";
    const { byMonth } = await getExpenseSummary(db, { ...scope, months: [month, base],
      from: (month < base ? month : base) + "-01", to: day });
    return compareMonths(byMonth, month, base);
  }

  const period = options.period ?? (name === "history" ? "recent_6" : "this_month");
  const range = period === "recent_6" ? { from: shiftMonth(current, -5) + "-01", to: day } : dateRange(period, day);
  const filters = { ...scope, ...range, item: options.item };
  if (name === "search") return details(await searchExpenses(db, filters));
  if (name === "ranking") {
    const rows = await rankExpenseItems(db, filters, { order: "desc", limit: options.limit ?? 5 });
    return rows.map((row, i) => (i + 1) + "位　" + escapeDiscordText(row.item) + "　**" + yen(row.total) + "**").join("\n") || noData;
  }

  const { total, byCategory, byMonth } = await getExpenseSummary(db, filters);
  if (!byMonth.length) return noData;
  const lines = ["合計 **" + yen(total) + "**"];
  if (name === "breakdown") {
    for (const row of byCategory.sort((a, b) => b.total - a.total)) {
      lines.push(row.category + "　" + yen(row.total) + "（" + (total ? percent(100 * row.total / total) : "割合なし") + "）");
    }
  }
  if (name === "history") {
    const amounts = new Map(byMonth.map(row => [row.month, row.total]));
    const end = range.to.slice(0, 7);
    for (let key = range.from?.slice(0, 7) ?? byMonth[0].month; key <= end; key = shiftMonth(key, 1)) {
      lines.push(key + "　" + yen(amounts.get(key) ?? 0));
    }
  }
  return lines.join("\n");
}
