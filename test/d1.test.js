import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getPlatformProxy } from "wrangler";
import worker, { processDiscord } from "../src/index.js";
import { parseExpenseLines } from "../src/expenses.js";
import { saveExpenseMessages } from "../src/expense-store.js";
import { compareExpenseMonth, getExpenseSummary } from "../src/expense-reports.js";

const channelId = "100000000000000001";
const firstUser = "100000000000000002";
const secondUser = "100000000000000003";
let platform;
let db;

before(async () => {
  platform = await getPlatformProxy({ persist: false });
  db = platform.env.DB;
  const sql = await readFile(new URL("../migrations/0001_create_expenses.sql", import.meta.url), "utf8");
  const statements = sql.split(";").map(statement => statement.trim()).filter(Boolean);
  await db.batch(statements.map(statement => db.prepare(statement)));
});

beforeEach(async () => {
  await db.prepare("DELETE FROM expenses").run();
});

after(async () => {
  await platform?.dispose();
});

function mockMessage(id, content, userId = firstUser) {
  return {
    id,
    channel_id: channelId,
    author: { id: userId },
    timestamp: "2027-02-02T00:00:00Z",
    content,
    type: 0
  };
}

const save = (...messages) => saveExpenseMessages(db, messages.map(message =>
  ({ message, expenses: parseExpenseLines(message) })));

test("定期実行で複数行を保存し、同時リトライや編集後の再取得でも重複・混在しない", async t => {
  const message = mockMessage("100000000000000004", "\nカフェ ラテ 趣味 100\n雑談\nヘア カット 美容 300");
  const response = [message, mockMessage("100000000000000005", "パン 50", secondUser)];
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, `https://discord.com/api/v10/channels/${channelId}/messages?limit=50`);
    return Response.json(response);
  });
  t.mock.method(console, "log", () => {});
  const env = { DB: db, DISCORD_BOT_TOKEN: "mock", DISCORD_CHANNEL_ID: channelId, DISCORD_ALLOWED_USER_IDS: firstUser };

  await processDiscord(env);
  assert.equal((await getExpenseSummary(db)).total, 0);
  await Promise.all([worker.scheduled(null, env), worker.scheduled(null, env)]);
  message.content = "編集 1\n追加行 2\n追加行 3\n追加行 4\n追加行 5";
  message.edited_timestamp = "2027-02-03T00:00:00Z";
  await worker.scheduled(null, env);

  const { results } = await db.prepare(`
    SELECT message_id, line_number, channel_id, user_id, item, amount, posted_at,
      source_edited_at, deleted_at
    FROM expenses ORDER BY line_number
  `).all();
  const source = {
    message_id: message.id, channel_id: channelId, user_id: firstUser,
    posted_at: message.timestamp, source_edited_at: null, deleted_at: null
  };
  assert.deepEqual(results, [
    { ...source, line_number: 2, item: "カフェ ラテ", amount: 100 },
    { ...source, line_number: 4, item: "ヘア カット", amount: 300 }
  ]);
  await assert.rejects(db.prepare("INSERT INTO expenses SELECT * FROM expenses WHERE line_number = 2").run(),
    /UNIQUE constraint failed/);
});

async function seedHistory() {
  assert.equal(await save(
    mockMessage("dec", "2026/12/1 アイス カフェ 趣味 200\n2026/12/31 夕食 交際 400"),
    mockMessage("jan-first", "2027/1/1 アイス カフェ 趣味 300\n2027/1/31 ヘア カット 美容 600"),
    mockMessage("jan-second", "2027/1/2 アイス カフェ 趣味 300", secondUser),
    mockMessage("feb", "2027/2/1 コーヒー 趣味 50", secondUser),
    mockMessage("deleted", "2027/1/1 削除済み 999")
  ), 7);
  await db.prepare("UPDATE expenses SET deleted_at = ? WHERE message_id = ?")
    .bind("2027-02-03T00:00:00Z", "deleted").run();
}

test("出費日で年をまたいだ月別推移とカテゴリ別・ユーザー別の合計を計算する", async () => {
  await seedHistory();
  const { total, byMonth, byCategory, byUser } = await getExpenseSummary(db);
  assert.equal(total, 1850);
  assert.deepEqual(byMonth, [
    { month: "2026-12", total: 600 },
    { month: "2027-01", total: 1200 },
    { month: "2027-02", total: 50 }
  ]);
  assert.deepEqual(Object.fromEntries(byCategory.map(row => [row.category, row.total])),
    { 趣味費: 850, 交際費: 400, 美容費: 600 });
  assert.deepEqual(byUser, [{ userId: firstUser, total: 1500 }, { userId: secondUser, total: 350 }]);
});

test("期間の両端を含み、品目部分一致、カテゴリの別名、ユーザーを組み合わせて絞り込む", async () => {
  await seedHistory();
  const filters = { from: "2026-12-01", to: "2027-01-01", item: "アイス　カフェ", category: "しゅみ", userId: firstUser };
  const summary = await getExpenseSummary(db, filters);
  assert.deepEqual(summary, {
    total: 500,
    byMonth: [{ month: "2026-12", total: 200 }, { month: "2027-01", total: 300 }],
    byCategory: [{ category: "趣味費", total: 500 }],
    byUser: [{ userId: firstUser, total: 500 }]
  });
  assert.equal((await getExpenseSummary(db, { item: "%" })).total, 0);
  await assert.rejects(getExpenseSummary(db, { from: "2027-02-30" }), RangeError);
  await assert.rejects(getExpenseSummary(db, { from: "2027-02-01", to: "2027-01-01" }), RangeError);
});

test("1月と前年12月を月全体で比較し、カテゴリ別の増減と超過を返す", async () => {
  await seedHistory();
  const { byCategory, ...comparison } = await compareExpenseMonth(db, "2027-01");
  assert.deepEqual(comparison, {
    month: "2027-01", previousMonth: "2026-12",
    currentTotal: 1200, previousTotal: 600, difference: 600, changePercent: 100,
    previousHasData: true, exceedsPrevious: true
  });
  assert.deepEqual(Object.fromEntries(byCategory.map(({ category, ...row }) => [category, row])), {
    交際費: { currentTotal: 0, previousTotal: 400, difference: -400, changePercent: -100 },
    美容費: { currentTotal: 600, previousTotal: 0, difference: 600, changePercent: null },
    趣味費: { currentTotal: 600, previousTotal: 200, difference: 400, changePercent: 200 }
  });
  const filtered = await compareExpenseMonth(db, "2027-01", {
    item: "カフェ", category: "しゅみ", userId: firstUser
  });
  assert.equal(filtered.currentTotal, 300);
  assert.equal(filtered.previousTotal, 200);
  assert.equal(filtered.changePercent, 50);
});

test("前月が空または0円相当なら増減率はnullで、同額は超過しない", async () => {
  await seedHistory();
  const emptySummary = await getExpenseSummary(db, { from: "2027-03-01" });
  assert.deepEqual(emptySummary, { total: 0, byMonth: [], byCategory: [], byUser: [] });
  const firstMonth = await compareExpenseMonth(db, "2026-12");
  assert.equal(firstMonth.previousTotal, 0);
  assert.equal(firstMonth.previousHasData, false);
  assert.equal(firstMonth.difference, 600);
  assert.equal(firstMonth.changePercent, null);
  assert.equal(firstMonth.exceedsPrevious, true);
  const emptyMonths = await compareExpenseMonth(db, "2027-04");
  assert.equal(emptyMonths.currentTotal, 0);
  assert.equal(emptyMonths.difference, 0);
  assert.equal(emptyMonths.changePercent, null);
  assert.equal(emptyMonths.exceedsPrevious, false);
  assert.deepEqual(emptyMonths.byCategory, []);
  await save(mockMessage("mar", "2027/3/1 コーヒー 趣味 50"));
  const equal = await compareExpenseMonth(db, "2027-03");
  assert.equal(equal.previousHasData, true);
  assert.equal(equal.changePercent, 0);
  assert.equal(equal.exceedsPrevious, false);
  await assert.rejects(compareExpenseMonth(db, "2027-13"), RangeError);
});
