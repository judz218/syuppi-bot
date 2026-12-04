# Discord出費管理Bot

指定チャンネルの直近50件から許可ユーザーの通常投稿・返信を抽出し、出費を行ごとに解析します。Worker の定期処理は出費を D1 に保存します。

## Discordの準備

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリの Bot 設定を開き、Message Content Intent を有効にします。Botトークンを取得し、ローカル設定に使います。
2. サーバーにBotを追加します。インストール時のスコープは bot、対象テキストチャンネルで必要な権限は「チャンネルを見る」「メッセージ履歴を読む」です。
3. Discordの「ユーザー設定」→「詳細設定」で開発者モードを有効にし、対象チャンネルと許可するユーザーの右クリックメニューから各IDをコピーします。

## ローカル設定と確認（PowerShell）

Node.js 22 と npm を使用します。初回だけプロジェクトのフォルダで実行します。

```powershell
npm.cmd ci
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

| 変数 | 入力する値 |
| --- | --- |
| DISCORD_BOT_TOKEN | Botトークン本体（先頭の Bot と空白はコードが付加） |
| DISCORD_CHANNEL_ID | 対象チャンネルの数字ID |
| DISCORD_ALLOWED_USER_IDS | 許可するユーザーの数字ID。複数は半角カンマ区切り |

許可ユーザーが対象チャンネルに「スタバ 800」と投稿し、次を実行します。

```powershell
npm.cmd run check:discord
```

「対象投稿 1 件、本文あり 1 件、出費 1 件」のように表示されます。対象が0件ならIDと履歴閲覧権限を、対象にテキスト投稿があるのに本文ありが0件なら Message Content Intent を確認します。HTTP 401 はトークン、403 はチャンネル権限、404 はチャンネルIDとアクセス可否を確認してください。429 は時間をおいて再試行してください。

Worker の定期実行設定は5分間隔です。確認コマンドは Discord の取得と解析を1回実行し、件数を表示します。D1 への書き込みは Worker の定期処理で行います。

## 出費の書き方

1行に「日付（任意） 品目 カテゴリ（任意） 金額」の順で記入します。品目はスペースを含められ、金額は正の整数円です。たとえば次の投稿からは2件を読み取ります。

```text
昨日 アイス カフェ ラテ ８００円
11/25 マツエク びよう 3,000
```

日付の省略時と「昨日」の基準は投稿時点の日本時間です。月/日は投稿当日以前の直近の該当日、年/月/日は指定どおりの日付です。金額の直前に `src/categories.js` の正式名または別名があり、その前に品目があるとき、カテゴリとして読み取ります。たとえば「寿司 ランチ 800」は品目「寿司 ランチ」、カテゴリ「その他」になります。不正な行はスキップし、先頭が「?」「？」の投稿は全行を除外します。

## ローカル D1 とテスト

リポジトリのルートで初回マイグレーションを適用します。ローカルデータは `.wrangler/` に保存されます。[Cloudflare のローカル D1 ドキュメント](https://developers.cloudflare.com/d1/best-practices/local-development/)

```powershell
npm.cmd ci
npm.cmd run db:migrate
npm.cmd test
```

テストは独立したローカル D1 とモック投稿を使用します。Cloudflare へのログインと Discord の認証情報は不要です。

## 集計

`src/expense-reports.js` の関数に D1 バインディング `env.DB` を渡して呼び出します。どちらも出費日を基準に集計し、品目の部分一致、カテゴリの正式名・別名、ユーザー ID の条件を組み合わせられます。

```js
import { compareExpenseMonth, getExpenseSummary } from "./src/expense-reports.js";

const summary = await getExpenseSummary(env.DB, {
  from: "2026-12-01", to: "2027-01-31", item: "カフェ", category: "趣味"
});
const comparison = await compareExpenseMonth(env.DB, "2027-01", { category: "趣味" });
```

- `getExpenseSummary` は両端を含む期間の合計、月別推移、カテゴリ別合計、ユーザー別合計を返します。期間指定を省略すると全期間が対象になり、月別推移には出費のある月が表示されます。
- `compareExpenseMonth` は指定月とその前月の全日を比較し、全体とカテゴリごとの差額・増減率、および前月合計を超えたかを返します。前月の出費がなければ前月合計は0円で、増減率は `null` になります。前月合計より大きい場合に超過となります。
