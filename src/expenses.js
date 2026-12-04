import { categoryAliases, defaultCategory } from "./categories.js";

const categories = new Map();
for (const [name, aliases] of Object.entries(categoryAliases)) {
  for (const label of [name, ...aliases]) categories.set(label.normalize("NFKC"), name);
}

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
  let expenseDate = postedDate;
  if (words[0] === "昨日" || /^\d+[/-]/.test(words[0])) {
    expenseDate = resolveDate(words.shift(), postedDate);
  }
  if (!expenseDate || (words.length !== 2 && words.length !== 3)) return null;
  const [item] = words;
  if (/^[?？]/.test(item)) return null;
  const category = words.length === 3 ? categories.get(words[1]) : defaultCategory;
  const match = /^¥?(\d{1,3}(?:,\d{3})+|\d+)円?$/.exec(words.at(-1));
  if (!category || !match) return null;
  const amount = Number(match[1].replaceAll(",", ""));
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  return { expenseDate, item, category, amount };
}

export function parseExpenses(message) {
  const content = message.content?.normalize("NFKC").trim();
  if (!content || content.startsWith("?")) return [];
  const instant = new Date(message.timestamp);
  if (!message.timestamp || !Number.isFinite(instant.getTime())) return [];
  const postedDate = tokyoDate.format(instant);
  const expenses = [];
  for (const line of content.split(/\r\n|[\r\n]/u)) {
    const expense = parseLine(line, postedDate);
    if (expense) expenses.push({
      messageId: message.id, userId: message.author.id, ...expense, postedAt: message.timestamp
    });
  }
  return expenses;
}
