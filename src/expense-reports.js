import { resolveCategory } from "./categories.js";

function requireDay(day) {
  if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const date = new Date(`${day}T00:00:00Z`);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day) return date;
  }
  throw new RangeError("出費日の指定は実在する日付（YYYY-MM-DD）にしてください。");
}

async function readTotals(db, { from, to, item, category, userId }) {
  const conditions = ["deleted_at IS NULL"];
  const values = [];
  if (from !== undefined) {
    requireDay(from);
    conditions.push("expense_date >= ?");
    values.push(from);
  }
  if (to !== undefined) {
    requireDay(to);
    conditions.push("expense_date <= ?");
    values.push(to);
  }
  if (from !== undefined && to !== undefined && from > to) {
    throw new RangeError("期間の終了日は開始日以降にしてください。");
  }
  if (item !== undefined) {
    conditions.push("instr(item, ?) > 0");
    values.push(item.normalize("NFKC").trim().replace(/\s+/gu, " "));
  }
  if (category !== undefined) {
    conditions.push("category = ?");
    values.push(resolveCategory(category) ?? category.normalize("NFKC").trim());
  }
  if (userId !== undefined) {
    conditions.push("user_id = ?");
    values.push(userId);
  }

  const { results } = await db.prepare(`
    SELECT substr(expense_date, 1, 7) AS month, category, user_id AS userId,
      sum(amount) AS total
    FROM expenses
    WHERE ${conditions.join(" AND ")}
    GROUP BY month, category, user_id
    ORDER BY month, category, user_id
  `).bind(...values).all();
  return results;
}

function addYen(left, right) {
  const total = left + right;
  if (!Number.isSafeInteger(total)) throw new RangeError("集計額が安全に扱える整数の範囲を超えました。");
  return total;
}

export async function getExpenseSummary(db, filters = {}) {
  const byMonth = new Map();
  const byCategory = new Map();
  const byUser = new Map();
  let total = 0;
  for (const row of await readTotals(db, filters)) {
    total = addYen(total, row.total);
    byMonth.set(row.month, addYen(byMonth.get(row.month) ?? 0, row.total));
    byCategory.set(row.category, addYen(byCategory.get(row.category) ?? 0, row.total));
    byUser.set(row.userId, addYen(byUser.get(row.userId) ?? 0, row.total));
  }

  return {
    total,
    byMonth: Array.from(byMonth, ([month, total]) => ({ month, total })),
    byCategory: Array.from(byCategory, ([category, total]) => ({ category, total })),
    byUser: Array.from(byUser, ([userId, total]) => ({ userId, total }))
  };
}

function compareTotals(currentTotal, previousTotal) {
  const difference = currentTotal - previousTotal;
  return {
    currentTotal,
    previousTotal,
    difference,
    changePercent: previousTotal === 0 ? null : (difference / previousTotal) * 100
  };
}

export async function compareExpenseMonth(db, month, { item, category, userId } = {}) {
  if (typeof month !== "string" || !/^\d{4}-\d{2}$/.test(month) || month.startsWith("0000-")) {
    throw new RangeError("対象月は YYYY-MM で指定してください。");
  }
  const previousDay = requireDay(`${month}-01`);
  const lastDay = new Date(previousDay);
  previousDay.setUTCDate(0);
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);

  const previousMonth = previousDay.toISOString().slice(0, 7);
  const from = `${previousMonth}-01`;
  const to = lastDay.toISOString().slice(0, 10);
  const rows = await readTotals(db, { from, to, item, category, userId });

  const totals = new Map();
  const categories = new Map();
  for (const row of rows) {
    totals.set(row.month, addYen(totals.get(row.month) ?? 0, row.total));
    const categoryTotals = categories.get(row.category) ?? new Map();
    categoryTotals.set(row.month, addYen(categoryTotals.get(row.month) ?? 0, row.total));
    categories.set(row.category, categoryTotals);
  }

  const currentTotal = totals.get(month) ?? 0;
  const previousTotal = totals.get(previousMonth) ?? 0;
  return {
    month,
    previousMonth,
    ...compareTotals(currentTotal, previousTotal),
    previousHasData: totals.has(previousMonth),
    exceedsPrevious: currentTotal > previousTotal,
    byCategory: Array.from(categories, ([category, categoryTotals]) => ({
      category,
      ...compareTotals(categoryTotals.get(month) ?? 0, categoryTotals.get(previousMonth) ?? 0)
    }))
  };
}
