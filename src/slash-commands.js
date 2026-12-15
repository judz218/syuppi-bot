import { maxQuestionLength } from "./question-intent.js";

const userOption = (required, description) => ({ type: 6, name: "user", description, required });

export const totalPeriods = [
  { name: "今月", value: "this_month" },
  { name: "先月", value: "last_month" },
  { name: "今年", value: "this_year" },
  { name: "昨年", value: "last_year" },
  { name: "全期間", value: "all" }
];

export const slashCommands = [
  { name: "sync", description: "新着の出費投稿を今すぐ取得します" },
  { name: "ask", description: "出費について質問します", options: [
    { type: 3, name: "question", description: "例：今月いくら使った？", required: true, max_length: maxQuestionLength }
  ] },
  { name: "total", description: "自分のグループの出費合計を表示します", options: [
    { type: 3, name: "period", description: "集計期間（省略時は今月）", choices: totalPeriods }
  ] },
  { name: "link", description: "アカウントの紐づけを申請します", options: [userOption(true, "申請先")] },
  { name: "accept", description: "自分宛ての紐づけ申請を承認します", options: [userOption(false, "申請元")] },
  { name: "reject", description: "自分宛ての紐づけ申請を拒否します", options: [userOption(false, "申請元")] },
  { name: "accounts", description: "紐づけ済みのアカウントを表示します" },
  { name: "unlink", description: "自分のアカウントの紐づけを解除します" },
  { name: "help", description: "出費の登録方法とコマンドを表示します" },
  { name: "categories", description: "出費のカテゴリ名と入力できる別名を表示します" }
];
