import { categoryAliases } from "./categories.js";
import { maxQuestionLength } from "./question-intent.js";

const userOption = (required, description) => ({ type: 6, name: "user", description, required });

export const totalPeriods = [
  { name: "今月", value: "this_month" },
  { name: "先月", value: "last_month" },
  { name: "今年", value: "this_year" },
  { name: "昨年", value: "last_year" },
  { name: "全期間", value: "all" }
];

const period = { type: 3, name: "period", description: "集計期間（省略時は今月）", choices: totalPeriods };
const category = { type: 3, name: "category", description: "カテゴリ（省略時はすべて）",
  choices: Object.keys(categoryAliases).map(name => ({ name, value: name })) };
const historyPeriod = { ...period, description: "集計期間（省略時は直近6か月）",
  choices: [{ name: "直近6か月", value: "recent_6" }, ...totalPeriods] };

export const reportCommands = [
  { name: "total", description: "自分のグループの出費合計を表示します", options: [period, category] },
  { name: "breakdown", description: "カテゴリ別の金額と割合を表示します", options: [period] },
  { name: "compare", description: "対象月と基準月の合計・差額・増減率を比較します", options: [
    { type: 3, name: "month", description: "対象月（YYYY-MM、省略時は今月）", max_length: 7 },
    { type: 3, name: "base", description: "基準月（YYYY-MM、省略時は対象月の前月）", max_length: 7 }, category
  ] },
  { name: "ranking", description: "品目別の出費合計を高い順に表示します", options: [
    period, category, { type: 4, name: "limit", description: "上位件数（省略時は5件）", min_value: 1, max_value: 25 }
  ] },
  { name: "history", description: "月別の出費推移を表示します", options: [historyPeriod, category] },
  { name: "search", description: "保存済みの出費明細を検索します", options: [
    { type: 3, name: "item", description: "品目の一部", max_length: 100 }, period, category
  ] }
];

export const slashCommands = [
  { name: "sync", description: "新着の出費投稿を今すぐ取得します" },
  { name: "ask", description: "出費について質問します", options: [
    { type: 3, name: "question", description: "例：今月いくら使った？", required: true, max_length: maxQuestionLength }
  ] },
  ...reportCommands,
  { name: "link", description: "アカウントの紐づけを申請します", options: [userOption(true, "申請先")] },
  { name: "accept", description: "自分宛ての紐づけ申請を承認します", options: [userOption(false, "申請元")] },
  { name: "reject", description: "自分宛ての紐づけ申請を拒否します", options: [userOption(false, "申請元")] },
  { name: "accounts", description: "紐づけ済みのアカウントを表示します" },
  { name: "unlink", description: "自分のアカウントの紐づけを解除します" },
  { name: "help", description: "出費の登録方法とコマンドを表示します" },
  { name: "categories", description: "出費のカテゴリ名と入力できる別名を表示します" },
  { name: "refresh", description: "本人または連携先の投稿を1件再確認します", options: [
    { type: 3, name: "link", description: "このチャンネルのメッセージリンク", required: true, max_length: 300 }
  ] }
];
