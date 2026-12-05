import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getPlatformProxy } from "wrangler";
import worker, { processDiscord } from "../src/index.js";
import { importDiscordHistory } from "../src/discord-history.js";
import { snowflakeAt } from "../src/discord.js";
import { syncDiscord } from "../src/discord-sync.js";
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
  async function migrate(migration) {
    const sql = await readFile(new URL(`../migrations/${migration}`, import.meta.url), "utf8");
    const statements = sql.split(";").map(statement => statement.trim()).filter(Boolean);
    await db.batch(statements.map(statement => db.prepare(statement)));
  }
  await migrate("0001_create_expenses.sql");
  await db.prepare(`
    INSERT INTO expenses (message_id, line_number, channel_id, user_id, expense_date, item, category, amount, posted_at)
    VALUES ('100000000000000009', 1, ?, ?, '2026-12-01', '既存', 'その他', 100, '2026-12-01T00:00:00Z')
  `).bind(channelId, firstUser).run();
  await migrate("0002_add_discord_sync.sql");
  assert.deepEqual(await db.prepare("SELECT message_id, had_expenses, checked_at FROM discord_messages").first(),
    { message_id: "100000000000000009", had_expenses: 1, checked_at: 0 });
  assert.equal((await getExpenseSummary(db)).total, 100);
});

beforeEach(async () => {
  await db.batch(["expenses", "discord_messages", "discord_sync"].map(table => db.prepare(`DELETE FROM ${table}`)));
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

test("定期実行で複数行を保存し、同時リトライでも重複しない", async t => {
  const message = mockMessage("100000000000000005", "\nカフェ ラテ 趣味 100\n雑談\nヘア カット 美容 300");
  const response = [message, mockMessage("100000000000000004", "パン 50", secondUser)];
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, `https://discord.com/api/v10/channels/${channelId}/messages?limit=50`);
    return Response.json(response);
  });
  t.mock.method(console, "log", () => {});
  const env = { DB: db, DISCORD_BOT_TOKEN: "mock", DISCORD_CHANNEL_ID: channelId, DISCORD_ALLOWED_USER_IDS: firstUser };

  await processDiscord(env);
  assert.equal((await getExpenseSummary(db)).total, 0);
  await Promise.all([worker.scheduled(null, env), worker.scheduled(null, env)]);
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

const envFor = database => ({
  DB: database, DISCORD_BOT_TOKEN: "mock", DISCORD_CHANNEL_ID: channelId, DISCORD_ALLOWED_USER_IDS: firstUser
});

function messageAt(time, content, userId = firstUser) {
  return { ...mockMessage(snowflakeAt(time), content, userId), timestamp: new Date(time).toISOString() };
}

function mockDiscord(t, listing, { details = listing, override } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.Authorization, "Bot mock");
    assert.equal(options.redirect, "error");
    const target = new URL(url);
    assert.equal(target.origin, "https://discord.com");
    const route = `/api/v10/channels/${channelId}/messages`;
    assert.ok(target.pathname === route || target.pathname.startsWith(`${route}/`));
    const id = target.pathname === route ? null : target.pathname.slice(route.length + 1);
    const before = target.searchParams.get("before");
    const limit = Number(target.searchParams.get("limit"));
    const request = { id, before, limit };
    calls.push(request);
    const response = override?.(request);
    if (response) return response;
    if (id) {
      const message = details.find(message => message.id === id);
      return message ? Response.json(message) : Response.json({ code: 10008 }, { status: 404 });
    }
    const eligible = listing.filter(message => !before || BigInt(message.id) < BigInt(before));
    eligible.sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1);
    return Response.json(eligible.slice(0, limit));
  });
  return calls;
}

const readState = () => db.prepare("SELECT * FROM discord_sync WHERE channel_id = ?").bind(channelId).first();
const expenseRows = messageId => db.prepare(`
  SELECT line_number, item, amount, category, expense_date, deleted_at
  FROM expenses WHERE message_id = ? ORDER BY line_number
`).bind(messageId).all().then(({ results }) => results);

test("投稿日の日本時間範囲で50件を超える過去ログを取得し、ドライラン・再取り込みを安全に行う", async t => {
  const midnight = Date.parse("2026-12-01T00:00:00+09:00");
  const listing = Array.from({ length: 120 }, (_, index) => messageAt(midnight + index, "カフェ ラテ 10"));
  listing.push(
    messageAt(midnight - 1, "範囲外 999"),
    messageAt(midnight + 86_400_000, "範囲外 999"),
    messageAt(midnight + 200, "許可対象外 999", secondUser),
    { ...messageAt(midnight + 201, "Bot 999"), author: { id: firstUser, bot: true } },
    { ...messageAt(midnight + 202, "返信 20"), type: 19 }
  );
  const calls = mockDiscord(t, listing);
  const period = { from: "2026-12-01", to: "2026-12-01" };
  const dryRun = await importDiscordHistory(envFor(), { ...period, dryRun: true });
  assert.deepEqual(dryRun, { pages: 3, messages: 121, expenseLines: 121, writtenLines: 0 });
  assert.equal((await getExpenseSummary(db)).total, 0);
  assert.equal(await readState(), null);
  assert.equal(calls[0].before, listing[121].id);
  assert.notEqual(calls[0].before, calls[1].before);
  assert.equal((await importDiscordHistory(envFor(db), period)).writtenLines, 121);
  assert.equal((await importDiscordHistory(envFor(db), period)).writtenLines, 0);
  assert.equal((await getExpenseSummary(db)).total, 1220);
  assert.equal(await readState(), null);
  await assert.rejects(importDiscordHistory(envFor(db), { from: "2026-12-02", to: "2026-12-01" }), RangeError);
});

test("D1保存失敗時にページ位置を進めず、新着の山を複数回の定期実行で取りこぼさず処理する", async t => {
  const time = Date.parse("2027-02-02T00:00:00Z");
  const first = messageAt(time, "最初 1");
  const listing = [first];
  const calls = mockDiscord(t, listing);
  await syncDiscord(envFor(db), time);
  listing.push(...Array.from({ length: 201 }, (_, index) => messageAt(time + index + 1, "新着 1")));
  const latest = listing.at(-1);
  const firstPageOldest = listing[listing.length - 50];
  let saves = 0;
  const failingDb = {
    prepare: db.prepare.bind(db),
    batch(statements) {
      if (++saves === 2) throw new Error("モックD1保存失敗");
      return db.batch(statements);
    }
  };
  await assert.rejects(syncDiscord(envFor(failingDb), time + 300_000), /モックD1保存失敗/);
  assert.equal((await readState()).last_message_id, first.id);
  assert.equal((await readState()).sweep_high_id, latest.id);
  assert.equal((await readState()).sweep_before_id, firstPageOldest.id);
  assert.equal((await getExpenseSummary(db)).total, 51);

  const arrivedMidSweep = messageAt(time + 1000, "次の取得 1");
  listing.push(arrivedMidSweep);
  const beforeResume = calls.length;
  await syncDiscord(envFor(db), time + 600_000);
  assert.equal(calls[beforeResume].before, firstPageOldest.id);
  assert.equal(calls.length - beforeResume, 3);
  assert.equal((await readState()).last_message_id, first.id);
  assert.equal((await getExpenseSummary(db)).total, 201);

  await syncDiscord(envFor(db), time + 601_000);
  assert.equal((await readState()).last_message_id, latest.id);
  assert.equal((await getExpenseSummary(db)).total, 202);
  await syncDiscord(envFor(db), time + 602_000);
  assert.equal((await readState()).last_message_id, arrivedMidSweep.id);
  assert.equal((await getExpenseSummary(db)).total, 203);
  listing.pop();
  await syncDiscord(envFor(db), time + 603_000);
  assert.equal((await readState()).last_message_id, arrivedMidSweep.id);
});

test("取得途中に閲覧結果が空になっても、閲覧権限を確認できるまで上限IDを確定しない", async t => {
  const time = Date.parse("2027-02-02T00:00:00Z");
  const listing = Array.from({ length: 151 }, (_, index) => messageAt(time + index, "出費 1"));
  let historyHidden = false;
  mockDiscord(t, listing, { override({ id }) {
    if (!id && historyHidden) return Response.json([]);
  } });
  await syncDiscord(envFor(db), time + 1000);
  const pending = await readState();
  assert.equal(pending.last_message_id, null);
  assert.equal(pending.sweep_before_id, listing[1].id);
  historyHidden = true;
  await syncDiscord(envFor(db), time + 2000);
  assert.deepEqual(await readState(), pending);
  historyHidden = false;
  await syncDiscord(envFor(db), time + 3000);
  assert.equal((await getExpenseSummary(db)).total, 151);
  assert.equal((await readState()).last_message_id, listing.at(-1).id);
});

test("古い出費と最近の雑談を個別確認し、金額・品目・カテゴリ・日付と複数行の増減を同期する", async t => {
  const time = Date.parse("2027-02-02T00:00:00Z");
  const initial = messageAt(time - 86_400_000 * 60, "パン 100\n夕食 交際 300\n本 趣味 400");
  const chat = messageAt(time - 1000, "こんにちは");
  const listing = [initial, chat];
  const details = [...listing];
  const calls = mockDiscord(t, listing, { details });
  await syncDiscord(envFor(db), time);
  assert.equal((await getExpenseSummary(db)).total, 800);
  listing.splice(0, 1); // 古い投稿は一覧に現れない。
  const editedAt = "2027-02-02T00:10:00.123456+00:00";
  details[0] = {
    ...initial,
    edited_timestamp: editedAt,
    content: "2027/1/31 本 交際 450\nアイス カフェ 趣味 250\n雑談\nヘア カット 美容 500"
  };
  details[1] = { ...chat, edited_timestamp: editedAt, content: "コーヒー 30" };
  await syncDiscord(envFor(db), time + 900_000);
  assert.deepEqual(calls.filter(call => call.id).map(call => call.id), [initial.id, chat.id]);
  assert.deepEqual(await expenseRows(initial.id), [
    { line_number: 1, item: "本", amount: 450, category: "交際費", expense_date: "2027-01-31", deleted_at: null },
    { line_number: 2, item: "アイス カフェ", amount: 250, category: "趣味費", expense_date: "2026-12-04", deleted_at: null },
    { line_number: 3, item: "本", amount: 400, category: "趣味費", expense_date: "2026-12-04",
      deleted_at: "2027-02-02T00:15:00.000Z" },
    { line_number: 4, item: "ヘア カット", amount: 500, category: "美容費", expense_date: "2026-12-04", deleted_at: null }
  ]);
  // A delayed older observation (even within the same millisecond) must not restore obsolete lines.
  await save({ ...initial, edited_timestamp: "2027-02-02T00:10:00.123455+00:00" });
  assert.equal((await getExpenseSummary(db)).total, 1230);
  details[0] = { ...details[0], edited_timestamp: "2027-02-02T00:20:00Z", content: "今日は寒いね" };
  await syncDiscord(envFor(db), time + 1_800_000);
  assert.equal((await getExpenseSummary(db)).total, 30);
  assert.ok((await expenseRows(initial.id)).every(line => line.deleted_at));
});

test("通信障害、権限不足、別の404、本文非公開では削除せず、個別の10008で全行を論理削除する", async t => {
  const time = Date.parse("2027-02-02T00:00:00Z");
  const expense = messageAt(time - 86_400_000 * 60, "カフェ 50\nパン 100");
  const listing = [expense];
  const details = [...listing];
  let errorMode = "network";
  mockDiscord(t, listing, { details, override({ id }) {
    if (!id) return;
    if (errorMode === "network") throw new TypeError("mock network failure");
    if (errorMode === "forbidden") return Response.json({ code: 50013 }, { status: 403 });
    if (errorMode === "channel") return Response.json({ code: 10003 }, { status: 404 });
    if (errorMode === "malformed") return new Response("bad gateway", { status: 502 });
  } });
  await syncDiscord(envFor(db), time);
  listing.pop();
  for (const mode of ["network", "forbidden", "channel", "malformed"]) {
    errorMode = mode;
    await assert.rejects(syncDiscord(envFor(db), time + 900_000));
    assert.equal((await getExpenseSummary(db)).total, 150);
  }
  errorMode = "none";
  details[0] = { ...expense, edited_timestamp: "2027-02-02T00:14:00Z", content: "" };
  await syncDiscord(envFor(db), time + 900_000);
  assert.equal((await getExpenseSummary(db)).total, 150);
  details.pop();
  await syncDiscord(envFor(db), time + 1_800_000);
  assert.equal((await getExpenseSummary(db)).total, 0);
  assert.ok((await expenseRows(expense.id)).every(line => line.deleted_at));
  await save({ ...expense, edited_timestamp: "2027-02-02T00:35:00Z" });
  assert.equal((await getExpenseSummary(db)).total, 0);
});

test("HTTP 429の待機期限をD1に保存し、期限前の定期実行ではAPIを再呼び出ししない", async t => {
  const message = messageAt(Date.parse("2027-02-02T00:00:00Z"), "カフェ 50");
  const calls = mockDiscord(t, [message], { override() {
    return Response.json({ retry_after: 600 }, { status: 429 });
  } });
  t.mock.method(console, "warn", () => {});
  await syncDiscord(envFor(db));
  const state = await readState();
  assert.equal(state.last_message_id, null);
  assert.ok(state.retry_not_before > Date.now() + 590_000);
  await syncDiscord(envFor(db));
  assert.equal(calls.length, 1);
  assert.equal((await getExpenseSummary(db)).total, 0);
});

test("古い登録済み投稿の個別確認は5件ずつ進み、未登録の古い雑談は期限外になる", async t => {
  const time = Date.parse("2027-02-02T00:00:00Z");
  const past = time - 86_400_000 * 8;
  const listing = Array.from({ length: 7 }, (_, index) => messageAt(past + index, "出費 1"));
  const pastChat = messageAt(past + 100, "こんにちは");
  const calls = mockDiscord(t, [...listing, pastChat]);
  await syncDiscord(envFor(db), past + 100);
  await syncDiscord(envFor(db), time);
  const checked = calls.filter(call => call.id);
  assert.equal(checked.length, 5);
  await syncDiscord(envFor(db), time + 300_000);
  assert.deepEqual(new Set(calls.filter(call => call.id).map(call => call.id)),
    new Set(listing.map(message => message.id)));
  assert.equal(calls.filter(call => call.id).length, 7);
});
