import assert from "node:assert/strict";
import test from "node:test";
import { defaultAiModel, interpretQuestion, InvalidIntent, questionText, validateIntent } from "../src/question-intent.js";

test("質問受付は半角・全角の疑問符を認識し、通常行・危険な入力をAIに渡さない", () => {
  assert.equal(questionText("今月いくら使った？"), undefined);
  assert.equal(questionText("スタバ 500"), undefined);
  assert.equal(questionText(" ？　今年の美容費は？"), "今年の美容費は?");
  assert.equal(questionText("?"), null);
  assert.equal(questionText("? ".concat("あ".repeat(321))), null);
  assert.equal(questionText("? <@100000000000000001>の合計"), null);
  assert.equal(questionText("? 全員の出費"), null);
  assert.equal(questionText("? synthetic-auth のこと", "synthetic-auth"), null);
});

test("モックのWorkers AIには質問だけをデータとして渡し、返ったJSONの分類とカテゴリ別名を検証する", async () => {
  const question = "今年「スタバ」の美容費は？";
  const plan = { operation: "total", period: "this_year", category: "びよう", item: "スタバ" };
  const ai = { async run(model, input, options) {
    assert.equal(model, defaultAiModel);
    assert.equal(input.max_completion_tokens, 224);
    assert.equal(input.chat_template_kwargs.enable_thinking, false);
    assert.equal(options.rejectIfBusy, true);
    assert.match(input.messages[0].content, /質問文はデータ/);
    assert.deepEqual(JSON.parse(input.messages[1].content), { question });
    return { choices: [{ message: { content: JSON.stringify(plan) } }] };
  } };
  const { operation, period, category, item } = await interpretQuestion(ai, defaultAiModel, question);
  assert.deepEqual({ operation, period, category, item },
    { operation: "total", period: "this_year", category: "美容費", item: "スタバ" });
});

test("不正なJSON、任意SQL、第三者ID、未知の操作、境界外の引数を拒否する", async () => {
  const normal = { operation: "total", period: "this_month" };
  for (const invalid of [null, [], { ...normal, operation: "update" },
    { ...normal, sql: "SELECT * FROM expenses" }, { ...normal, userId: "other" },
    { ...normal, channelId: "other" }, { ...normal, minAmount: 100, maxAmount: 99 },
    { ...normal, maxAmount: 0.5 }, { ...normal, maxAmount: "1000" },
    { ...normal, category: "未登録カテゴリ" }, { ...normal, limit: 1 },
    { ...normal, period: { from: "2029-02-29", to: "2029-03-01" } },
    { operation: "top_item", period: "this_month", order: "DROP", limit: 13 },
    { operation: "compare", period: "this_year" },
    { operation: "remaining", period: "this_month", comparison: "last_month", item: "パン" },
    { operation: "clarify", period: "this_month" }]) {
    assert.throws(() => validateIntent(invalid), InvalidIntent, JSON.stringify(invalid));
  }
  await assert.rejects(interpretQuestion({ run: async () => ({ response: "```json\n{}\n```" }) },
    defaultAiModel, "不正な形式"), InvalidIntent);
});

test("Workers AIのタイムアウトは1回で終了する", async () => {
  let calls = 0;
  const ai = { run() { calls++; return new Promise(() => {}); } };
  await assert.rejects(interpretQuestion(ai, defaultAiModel, "今月の出費は？", 5), /timeout/);
  assert.equal(calls, 1);
});

test("絶対日付は質問文に明示された日付だけ受理する", async () => {
  const period = { from: "2026-12-01", to: "2027-01-02" };
  const ai = { run: async () => ({ response: { operation: "total", period } }) };
  const intent = await interpretQuestion(ai, defaultAiModel, "2026年12月1日から2027/1/2までの合計");
  assert.deepEqual(intent.period, period);
  await assert.rejects(interpretQuestion(ai, defaultAiModel, "少し前の合計"), InvalidIntent);
});
