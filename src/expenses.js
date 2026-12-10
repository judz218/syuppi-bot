import { defaultCategory, resolveCategory } from "./categories.js";

const tokyoDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit"
});

function calendarDate(year, month, day) {
  const iso = [String(year).padStart(4, "0"), month.padStart(2, "0"), day.padStart(2, "0")].join("-");
  const date = new Date(iso + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso + "T") ? iso : null;
}

function resolveDate(token, postedDate) {
  if (token === "昨日") {
    const day = new Date(postedDate + "T00:00:00Z");
    day.setUTCDate(day.getUTCDate() - 1);
    return day.toISOString().slice(0, 10);
  }
  const parts = /^(?:(\d{4})\/)?(\d{1,2})\/(\d{1,2})$/.exec(token);
  if (!parts) return null;
  const [, year, month, day] = parts;
  if (year) return calendarDate(year, month, day);

  // 2/29 では直前のうるう年まで戻る。世紀境界では最大8年空く。
  const currentYear = Number(postedDate.slice(0, 4));
  for (let offset = 0; offset <= 8; offset++) {
    const candidate = calendarDate(currentYear - offset, month, day);
    if (candidate && candidate <= postedDate) return candidate;
  }
  return null;
}

function parseLine(line, postedDate) {
  const words = line.trim().split(/\s+/u);
  const match = /^¥?(\d{1,3}(?:,\d{3})+|\d+)円?$/.exec(words.pop());
  if (!match || words.length === 0) return null;
  const amount = Number(match[1].replaceAll(",", ""));
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;

  let expenseDate = postedDate;
  if (words[0] === "昨日" || /^\d+(?:\/|-\d)/.test(words[0])) {
    expenseDate = resolveDate(words.shift(), postedDate);
  }
  if (!expenseDate || !words.length || /^[?？]/.test(words[0])) return null;

  const category = words.length > 1 ? resolveCategory(words.at(-1)) : undefined;
  if (category) words.pop();
  const item = words.join(" ");
  return { expenseDate, item, category: category ?? defaultCategory, categorySpecified: category !== undefined, amount };
}

export function parseExpenseLines(message) {
  const content = message.content?.normalize("NFKC");
  if (!content || /^(?:\?|!(?:link|accept|reject|accounts|unlink|help)(?:\s|$))/u.test(content.trimStart())) return [];
  const instant = new Date(message.timestamp);
  if (!message.timestamp || !Number.isFinite(instant.getTime())) return [];
  const postedDate = tokyoDate.format(instant);
  const expenses = [];
  const lines = content.split(/\r\n|[\r\n]/u);
  for (const [index, line] of lines.entries()) {
    const expense = parseLine(line, postedDate);
    if (expense) expenses.push({
      messageId: message.id, lineNumber: index + 1, userId: message.author.id,
      ...expense, postedAt: message.timestamp
    });
  }
  return expenses;
}

export function parseExpenses(message) {
  return parseExpenseLines(message).map(({ lineNumber, categorySpecified, ...expense }) => expense);
}
