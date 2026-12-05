# Discord出費管理Bot

指定チャンネルの許可ユーザーの通常投稿・返信を行ごとに解析し、出費を D1 に保存します。過去ログの一括取り込みと、定期処理での新着取得・編集・削除の同期に対応しています。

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

確認コマンドは直近50件を1回取得・解析し、件数を表示します。D1 への書き込みは定期処理または過去ログ取り込みで行います。

## 過去ログの一括取り込み

Discord 接続を行う環境で、`.dev.vars` を設定し、ローカル D1 のマイグレーションを適用してから実行します。期間は投稿日時の日本時間で指定し、両端の日付を含みます。`--from`・`--to` は個別に省略でき、省略した側は取得可能な履歴全体に広がります。1ページ50件ずつ過去へたどります。[Discord のメッセージ取得 API](https://docs.discord.com/developers/resources/message#get-channel-messages)

```powershell
npm.cmd run import:discord -- --from 2026-11-01 --to 2026-11-30 --dry-run
npm.cmd run import:discord -- --from 2026-11-01 --to 2026-11-30
```

ドライランは Discord から取得した投稿と出費行を数えます。通常実行はローカル D1 に保存し、更新した出費行も件数に含めます。途中で失敗した場合、同じ期間を再実行できます。同じメッセージID・行番号は重複せず、古い版で新しい版を上書きしません。定期処理の取得位置は独立しており、取り込みコマンドから通知は送信されません。HTTP 429 では Discord が指定した待機時間を尊重し、30秒を超える場合は待機時間を表示して終了します。[Discord のレート制限](https://docs.discord.com/developers/topics/rate-limits#exceeding-a-rate-limit)

## 定期同期の範囲と遅延

- 5分ごとに、チャンネルごとの保存済み位置より新しい投稿を最大3ページ、計150件ずつ取得します。初回は閲覧可能な履歴を新しい方からたどります。ページの保存後に途中位置を記録し、全ページを処理してから今回の上限IDを確定します。途中で到着した投稿は次の取得区間で処理します。新着件数が処理量を上回ると取得が遅れます。
- 登録履歴のある投稿は投稿日にかかわらず、未登録の投稿は投稿から7日以内に確認します。どちらも許可ユーザーを対象に、確認が古い順に1回各5件まで個別取得します。再確認間隔は最低15分で、対象が多いほど検出が遅れます。許可ユーザーを追加した場合は、そのユーザーの過去分を取り込みコマンドで対象にできます。
- 編集時は投稿単位で全行を再解析し、不要になった行を集計対象から外します。本文が空で Discord が本文を非公開にした可能性がある場合は、既存の出費行を保持します。削除は個別取得で HTTP 404 かつ Discord エラーコード `10008` が返った場合に論理削除します。一覧の欠落、認証・権限エラー、通信エラーでは保存済みの行を維持します。[Discord のエラーコード](https://docs.discord.com/developers/topics/opcodes-and-status-codes#json-json-error-codes)
- 1回の定期実行は、履歴閲覧の確認も含め Discord API を最大14回呼び出します。各要求のタイムアウトは10秒で、429の待機期限は D1 に保持します。通信・D1エラーは失敗した位置から次回再開します。Cloudflare のCPU・日次D1使用量と Discord のレート制限は実行時間や検出遅延に影響します。取得前に削除された投稿や、確認間隔内に完結した途中の編集履歴は取得できません。[Workers の実行制限](https://developers.cloudflare.com/workers/platform/limits/) [D1 の制限](https://developers.cloudflare.com/d1/platform/limits/)

## 出費の書き方

1行に「日付（任意） 品目 カテゴリ（任意） 金額」の順で記入します。品目はスペースを含められ、金額は正の整数円です。たとえば次の投稿からは2件を読み取ります。

```text
昨日 アイス カフェ ラテ ８００円
11/25 マツエク びよう 3,000
```

日付の省略時と「昨日」の基準は投稿時点の日本時間です。月/日は投稿当日以前の直近の該当日、年/月/日は指定どおりの日付です。金額の直前に `src/categories.js` の正式名または別名があり、その前に品目があるとき、カテゴリとして読み取ります。たとえば「寿司 ランチ 800」は品目「寿司 ランチ」、カテゴリ「その他」になります。不正な行はスキップし、先頭が「?」「？」の投稿は全行を除外します。

## ローカル D1 とテスト

リポジトリのルートでローカルのマイグレーションを適用します。同期用の追加マイグレーションは既存の出費データを保持し、登録済みの投稿を確認対象に移します。ローカルデータは `.wrangler/` に保存されます。[Cloudflare のローカル D1 ドキュメント](https://developers.cloudflare.com/d1/best-practices/local-development/)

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
