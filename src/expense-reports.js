import { resolveCategory } from "./categories.js";

export function requireDay(day) {
  if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const date = new Date(`${day}T00:00:00Z`);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day) return date;
  }
  throw new RangeError("出費日の指定は実在する日付（YYYY-MM-DD）にしてください。");
}

function expenseFilter({ from, to, item, category, userId, userIds, channelId, months, minAmount, maxAmount }) {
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
  if (userIds !== undefined) {
    conditions.push("user_id IN (SELECT value FROM json_each(?))");
    values.push(JSON.stringify(userIds));
  }
  if (channelId !== undefined) {
    conditions.push("channel_id = ?");
    values.push(channelId);
  }
  if (months !== undefined) {
    conditions.push("substr(expense_date, 1, 7) IN (SELECT value FROM json_each(?))");
    values.push(JSON.stringify(months));
  }
  if (minAmount !== undefined) {
    conditions.push("amount >= ?");
    values.push(minAmount);
  }
  if (maxAmount !== undefined) {
    conditions.push("amount <= ?");
    values.push(maxAmount);
  }
  return { where: conditions.join(" AND "), values };
}

async function readTotals(db, filters) {
  const { where, values } = expenseFilter(filters);
  const { results } = await db.prepare(`
    SELECT substr(expense_date, 1, 7) AS month, category, user_id AS userId,
      sum(amount) AS total
    FROM expenses
    WHERE ${where}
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

export function compareTotals(currentTotal, previousTotal) {
  const difference = currentTotal - previousTotal;
  return {
    currentTotal,
    previousTotal,
    difference,
    changePercent: previousTotal === 0 ? null : (difference / previousTotal) * 100
  };
}

export function remainingToExceed(currentTotal, previousTotal) {
  return currentTotal > previousTotal ? 0n : BigInt(previousTotal) - BigInt(currentTotal) + 1n;
}

export async function rankExpenseItems(db, filters, { order, limit }) {
  const { where, values } = expenseFilter(filters);
  const direction = order === "asc" ? "ASC" : "DESC";
  const { results } = await db.prepare(`
    SELECT item, sum(amount) AS total FROM expenses
    WHERE ${where}
    GROUP BY item
    ORDER BY total ${direction}, item
    LIMIT ?
  `).bind(...values, limit).all();
  return results.map(row => ({ item: row.item, total: addYen(0, row.total) }));
}

export async function searchExpenses(db, filters) {
  const { where, values } = expenseFilter(filters);
  const { results } = await db.prepare(`
    SELECT expense_date AS day, item, category, amount,
      count(*) OVER () AS matches, sum(amount) OVER () AS total
    FROM expenses WHERE ${where}
    ORDER BY expense_date DESC, posted_at DESC, message_id DESC, line_number
    LIMIT 500
  `).bind(...values).all();
  return { rows: results, count: results[0]?.matches ?? 0, total: addYen(0, results[0]?.total ?? 0) };
}

export function shiftMonth(month, offset) {
  const date = requireDay(`${month}-01`);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 7);
}

export function lastDayOfMonth(month) {
  const date = requireDay(`${month}-01`);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}

export async function getMonthBreakdown(db, months, filters = {}) {
  if (months.length === 0) return new Map();
  const ordered = [...new Set(months)].sort();
  const rows = await readTotals(db, { ...filters, months: ordered,
    from: `${ordered[0]}-01`, to: lastDayOfMonth(ordered.at(-1)) });
  const breakdown = new Map();
  for (const { month, category, total } of rows) {
    const monthTotals = breakdown.get(month) ?? { total: 0, categories: new Map() };
    monthTotals.total = addYen(monthTotals.total, total);
    monthTotals.categories.set(category, addYen(monthTotals.categories.get(category) ?? 0, total));
    breakdown.set(month, monthTotals);
  }
  return breakdown;
}

export function compareMonthBreakdown(breakdown, month, previousMonth) {
  const current = breakdown.get(month);
  const previous = breakdown.get(previousMonth);
  const currentTotal = current?.total ?? 0;
  const previousTotal = previous?.total ?? 0;
  // Preserve the earlier month's category ordering for existing report callers.
  const categories = new Set([...(previous?.categories.keys() ?? []), ...(current?.categories.keys() ?? [])]);
  return {
    month,
    previousMonth,
    ...compareTotals(currentTotal, previousTotal),
    previousHasData: previous !== undefined,
    exceedsPrevious: currentTotal > previousTotal,
    byCategory: Array.from(categories, category => ({
      category,
      ...compareTotals(current?.categories.get(category) ?? 0, previous?.categories.get(category) ?? 0)
    }))
  };
}

export async function compareExpenseMonth(db, month, { item, category, userId, userIds, channelId } = {}) {
  if (typeof month !== "string" || !/^\d{4}-\d{2}$/.test(month) || month.startsWith("0000-")) {
    throw new RangeError("対象月は YYYY-MM で指定してください。");
  }
  const previousMonth = shiftMonth(month, -1);
  const breakdown = await getMonthBreakdown(db, [previousMonth, month], { item, category, userId, userIds, channelId });
  return compareMonthBreakdown(breakdown, month, previousMonth);
}
