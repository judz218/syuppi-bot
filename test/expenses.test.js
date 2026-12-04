import test from "node:test";
import assert from "node:assert/strict";
import { parseExpenseLines, parseExpenses } from "../src/expenses.js";

// UTCでは11月24日、日本時間では11月25日午前0時。
const message = { id: "991", author: { id: "992" }, timestamp: "2026-11-24T15:00:00Z" };
const parse = (content, timestamp = message.timestamp) => parseExpenses({ ...message, content, timestamp });

for (const [input, expenseDate, item, category, amount] of [
  ["スタバ 800", "2026-11-25", "スタバ", "その他", 800],
  ["スタバ 趣味 800", "2026-11-25", "スタバ", "趣味費", 800],
  ["マツエク 美容 3000", "2026-11-25", "マツエク", "美容費", 3000],
  ["昨日 スタバ 800", "2026-11-24", "スタバ", "その他", 800],
  ["11/25 スタバ 交際 800", "2026-11-25", "スタバ", "交際費", 800],
  ["2026/11/25 スタバ 交際 800", "2026-11-25", "スタバ", "交際費", 800],
  ["　１１／２５　ﾏﾂｴｸ　びよう　￥３，０００円　", "2026-11-25", "マツエク", "美容費", 3000]
]) {
  test(input, () => assert.deepEqual(parse(input), [{
    messageId: message.id, userId: message.author.id, expenseDate, item, category, amount,
    postedAt: message.timestamp
  }]));
}

test("カテゴリの正式名と読みを解決する", () => {
  for (const [name, aliases] of [
    ["美容費", ["美容費", "びよう"]], ["趣味費", ["趣味費", "しゅみ"]],
    ["交際費", ["交際費", "こうさい"]], ["その他", ["その他"]]
  ]) {
    for (const alias of aliases) assert.equal(parse(`品目 ${alias} 100`)[0].category, name);
  }
});

test("空行や雑談が混在しても元の順序で有効行だけを返す", () => {
  const expected = [...parse("スタバ 800"), ...parse("マツエク 美容 3000")];
  assert.deepEqual(parse("スタバ 800\r\nこんにちは\n\n寿司 50 だった\nマツエク 美容 3000"), expected);
});

test("空白を含む品目と任意カテゴリを末尾から解釈する", () => {
  const results = parse("昨日 アイス　カフェ\tラテ しゅみ ４５０円\n\n寿司 不明 50\n美容 100\n7-Eleven コーヒー 120");
  assert.deepEqual(results.map(({ item, category, amount }) => ({ item, category, amount })), [
    { item: "アイス カフェ ラテ", category: "趣味費", amount: 450 },
    { item: "寿司 不明", category: "その他", amount: 50 },
    { item: "美容", category: "その他", amount: 100 },
    { item: "7-Eleven コーヒー", category: "その他", amount: 120 }
  ]);
  assert.equal(results[0].expenseDate, "2026-11-24");
});

test("先頭の空行と不正な行を含めて1始まりの元の行番号を保持する", () => {
  const lines = parseExpenseLines({ ...message, content: "\r\nスタバ 800\r雑談\n\nカフェ ラテ 300" });
  assert.deepEqual(lines.map(line => line.lineNumber), [2, 5]);
});

test("質問の後続行もまとめて除外する", () => {
  for (const prefix of ["?", "？"]) assert.deepEqual(parse(`　\n${prefix} 今月いくら？\nスタバ 800`), []);
});

test("雑談・桁区切りの誤り・範囲外の金額・不正日付を除外する", () => {
  for (const input of ["", "800", "コーヒー美味しかった", "スタバ 800 だった", "パン -50",
    "パン 0", "パン 1.5", "パン 1,00", "パン 1e3", "パン 9007199254740992",
    "2/30 パン 50", "13/1 パン 50", "2025/2/29 パン 50", "昨日 800"]) {
    assert.deepEqual(parse(input), [], input);
  }
});

test("日本時間の元日を基準に昨日と年省略を判定する", () => {
  const instant = "2026-12-31T15:01:00Z";
  for (const [date, expected] of [["昨日", "2026-12-31"], ["12/31", "2026-12-31"],
    ["1/1", "2027-01-01"], ["1/2", "2026-01-02"], ["2/29", "2024-02-29"]]) {
    assert.equal(parse(`${date} パン 100`, instant)[0].expenseDate, expected);
  }
});
