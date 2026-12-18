# Windows からの本番デプロイ

以下は PC の PowerShell で本番確認を始めるときの手順です。初回は **Cron を停止したまま本番DBを準備し、過去ログと取得位置を入れてから Cron を開始**します。すでに稼働中の DB を更新するときは、末尾の「停止・復旧」を参照してください。

## 1. 専用フォルダーと Discord を準備する

Node.js 22 と Git を用意します。既存のローカル D1 を本番へ混ぜないよう、通常の開発フォルダーとは別の場所に新しくクローンします。

```powershell
git clone https://github.com/judz218/syuppi-bot.git syuppi-deploy
Set-Location syuppi-deploy
npm.cmd ci
npm.cmd test
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

`.dev.vars` に `DISCORD_BOT_TOKEN` と `DISCORD_CHANNEL_ID` を入力します。対象チャンネルを閲覧できるメンバーを確認してください。質問やレポートの返信もこのチャンネルに表示されます。`.dev.vars`、トークン、SQLエクスポートは Git やチャットに貼りません。

Discord Developer Portal の Bot 設定で Message Content Intent を有効にし、対象チャンネルで「チャンネルを見る」「メッセージ履歴を読む」「メッセージを送信」「埋め込みリンク」「ファイルを添付」を許可します。一般ユーザーが対象チャンネルへ確認用の出費を1件投稿し、次の読み取り専用コマンドで対象投稿、本文、出費が数えられることを確認します。

```powershell
npm.cmd run check:discord
```

401 はトークン、403 は権限、404 はチャンネルIDを確認します。本文ありが0件なら Message Content Intent と対象チャンネルを確認します。429 が出た場合は指定の時間を待ってから再試行します。[Discord の権限](https://docs.discord.com/developers/topics/permissions) [Discord のレート制限](https://docs.discord.com/developers/topics/rate-limits)

## 2. Cloudflare にログインして本番 D1 を作る

```powershell
npm.cmd exec -- wrangler login
npm.cmd exec -- wrangler whoami
npm.cmd exec -- wrangler d1 create syuppi-expenses-prod
```

ブラウザーの認証を済ませ、`whoami` で予定している Cloudflare アカウントを確認します。Free プランのまま作成し、表示された本番 D1 の `database_id` を控えます。[Wrangler のログイン](https://developers.cloudflare.com/workers/wrangler/commands/general/#login) [D1 の作成](https://developers.cloudflare.com/d1/get-started/)

## 3. 本番設定とマイグレーション

```powershell
Copy-Item wrangler.toml wrangler.production.toml
notepad wrangler.production.toml
```

`wrangler.production.toml` を以下のように設定します。`database_id` はステップ2で発行された値を使います。このファイルは同じフォルダーに置き、手順の Cloudflare 向けコマンドでは毎回 `--config .\wrangler.production.toml` を指定します。

```toml
name = "syuppi-bot-prod"
account_id = "whoamiで確認したアカウントのID"
main = "src/index.js"
compatibility_date = "2025-04-01"
compatibility_flags = ["fetch_redirect_error"]
workers_dev = false
preview_urls = false

[ai]
binding = "AI"

[vars]
AI_MODEL = "@cf/google/gemma-4-26b-a4b-it"
AI_DAILY_LIMIT = "0"
AI_GROUP_DAILY_LIMIT = "5"
SYNC_ENABLED = "false"
SYNC_PAGE_SIZE = "5"

[triggers]
crons = []

[[d1_databases]]
binding = "DB"
database_name = "syuppi-expenses-prod"
database_id = "発行された本番D1のID"
```

標準運用では AI を無効にします。［ai］の `AI` バインディングは Workers AI 用です。本番で使うモデルが Free 対応か、稼働直前に公式料金表で確認してください。HTTP ルートやカスタムドメインは設定しません。[Workers AI バインディング](https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/) [公式料金表](https://developers.cloudflare.com/workers-ai/platform/pricing/)

```powershell
npm.cmd exec -- wrangler d1 info syuppi-expenses-prod --config .\wrangler.production.toml
npm.cmd exec -- wrangler d1 migrations apply syuppi-expenses-prod --remote --config .\wrangler.production.toml
npm.cmd exec -- wrangler d1 migrations list syuppi-expenses-prod --remote --config .\wrangler.production.toml
```

対象の DB 名とIDを確認してから適用します。一覧で未適用のマイグレーションがないことを確認します。[D1 マイグレーション](https://developers.cloudflare.com/d1/reference/migrations/)

## 4. 停止状態でデプロイし、秘密情報を登録する

```powershell
npm.cmd exec -- wrangler deploy --config .\wrangler.production.toml
npm.cmd exec -- wrangler secret put DISCORD_BOT_TOKEN --config .\wrangler.production.toml
npm.cmd exec -- wrangler secret put DISCORD_CHANNEL_ID --config .\wrangler.production.toml
npm.cmd exec -- wrangler secret list --config .\wrangler.production.toml
```

それぞれの入力プロンプトにステップ1と同じ値を入力します。トークンをコマンド行に書くと端末履歴に残るため、プロンプトに入力します。`secret list` では名前を確認できます。Dashboard でも `syuppi-bot-prod` に Cron と公開ルートがないことを確認します。[Workers のシークレット](https://developers.cloudflare.com/workers/configuration/secrets/)

## 5. 過去ログと初期取得位置を移す

新規クローンのローカル D1 を使います。対象投稿や出費件数をドライランで確認し、全履歴を取り込みます。`--seed-cursor` は取得が完了した時点で、最初のページで読んだ最高のメッセージIDを保存します。この時点の履歴に対する登録通知、AI返信、アカウント操作は発生しません。

```powershell
npm.cmd run db:migrate
npm.cmd run import:discord -- --dry-run
npm.cmd run import:discord -- --seed-cursor
```

失敗したときは同じローカル D1 で再試行できます。初期取得位置が保存済みであれば次のエクスポートに進みます。履歴が完全に空の場合は取得位置も空です。想定に反して空なら、チャンネルと履歴閲覧権限を再確認します。

```powershell
npm.cmd exec -- wrangler d1 export syuppi-expenses-local --local --no-schema --table expenses --table discord_messages --table discord_sync --output .\.wrangler\production-initial.sql
npm.cmd exec -- wrangler d1 execute syuppi-expenses-prod --remote --config .\wrangler.production.toml --command "SELECT (SELECT COUNT(*) FROM expenses) AS expenses, (SELECT COUNT(*) FROM discord_messages) AS tracked, (SELECT COUNT(*) FROM discord_sync) AS cursors;"
```

本番側の3件の集計がすべて0であることを確認してから、データだけを移します。この SQL は通知キュー、質問キュー、AI 使用量、マイグレーション履歴を含みません。

```powershell
npm.cmd exec -- wrangler d1 execute syuppi-expenses-prod --remote --config .\wrangler.production.toml --file .\.wrangler\production-initial.sql
npm.cmd exec -- wrangler d1 execute syuppi-expenses-prod --remote --config .\wrangler.production.toml --command "SELECT (SELECT COUNT(*) FROM expenses) AS expenses, (SELECT COUNT(*) FROM discord_messages) AS tracked, (SELECT COUNT(*) FROM discord_sync) AS cursors, (SELECT COUNT(*) FROM discord_notifications) AS notifications, (SELECT COUNT(*) FROM expense_questions) AS questions;"
```

件数をローカルと照合し、履歴がある場合は `cursors` が1、`notifications` と `questions` が0であることを確認します。SQL は新規 DB 向けの通常の INSERT です。結果が不明な場合は再実行する前に本番の件数を確認します。書き込み上限で進まない場合は、Cron を止めた状態で当日の使用量と残りの割当を確認します。[D1 のインポート・エクスポート](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

## 6. 定期処理を開始して確認する

`wrangler.production.toml` で `SYNC_ENABLED = "true"`、`crons = ["*/5 * * * *"]` に変更します。まず `AI_DAILY_LIMIT = "0"` のままデプロイし、Bot に「リアクションの追加」を許可し、同じ人が複数の出費を同じ同期で登録し、各投稿に ✅ が付き、チャンネルにはメンションもプッシュ通知もない累計が1件だけ届くことを確認します。カテゴリを指定した場合だけカテゴリ累計も表示されます。初回の正常な取得後には最新の終了月またはその比較前月に有効な出費があるグループについて、終了月のレポートが作成されます。過去ログの取得位置はステップ5から引き継ぎます。

```powershell
npm.cmd exec -- wrangler deploy --config .\wrangler.production.toml
npm.cmd exec -- wrangler tail --config .\wrangler.production.toml
```

Cron の設定変更が反映されるまで最大15分かかることがあります。直近の Cron 実行でエラーがないこと、初期取り込みだけの過去ログに ✅ や累計通知が付いていないことを確認します。`AI_DAILY_LIMIT = "0"` を維持します。AI 質問を任意で有効にする場合のみ日次上限を正の値に設定します。[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

Workers の実行ログと CPU 時間、D1 の Row Metrics、Workers AI Dashboard の Neurons を確認します。初期の数日は登録直後と質問時の実行を見比べます。CPU 上限に近い場合は `SYNC_PAGE_SIZE` を1～25の範囲で下げ、1回のページを小さくします。AI のみ停止したい場合は `AI_DAILY_LIMIT = "0"` で再デプロイします。ローカル計測と上限は [STATUS.md](STATUS.md) に記載しています。[Workers の上限](https://developers.cloudflare.com/workers/platform/limits/) [D1 の使用量](https://developers.cloudflare.com/d1/platform/pricing/)

## 7. 停止・復旧

1. 全処理を止めるときは本番設定を `SYNC_ENABLED = "false"`、`crons = []` に変更して再デプロイします。Cron の反映を待ち、Dashboard でトリガー削除と新規実行の停止を確認します。進行中の実行や反映遅延があるため、DBを変更する前に停止を確認します。
2. CPU 超過はページ件数を下げ、権限エラーは Discord の設定と秘密情報を直します。D1 と Workers AI の無料枠のリセットは UTC 0時（日本時間9時）です。失敗した通知はD1に残り、出費の登録内容を確認できます。再開前に、送信済みの通知を管理テーブルから消す操作は避けます。
3. 既存DBを更新するときは停止中に追加マイグレーションを適用し、既存の出費・通知履歴を保持します。初期移行用SQLの再投入は不要です。
4. コードの戻し先は `npm.cmd exec -- wrangler deployments list --config .\wrangler.production.toml` で確認し、その版が現在のDB構造を使えることを確認します。停止を維持して旧コードを確認したい場合は、当該コミットの作業コピーに本番の停止設定を適用してデプロイします。Wrangler の `rollback` は以前の版を有効にする操作なので、設定やトリガーを別途確認します。
5. データ変更を元に戻す必要があるときは、停止後に本番をエクスポートして保管します。D1 の Time Travel で復元可能時点と対象 DB を確認し、復元後に消える変更を把握したうえで復元します。版の切り戻しで D1 の中身は戻りません。DB を戻すと Discord に送信済みの通知履歴まで戻るため、再送の影響を確認してから Cron を再開します。

[Worker の切り戻し](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

### 既存環境で累計通知に移行する

- 旧版の同期を停止して進行中の実行が終わったことを確認し、D1 のバックアップを保管します。セクション3の手順で `0008_expense_changes.sql` まで適用してから、新版を停止状態でデプロイします。
- 旧 `registration:*` の未送信・再試行中・送信中の個別返信は `skipped` に移します。該当する有効な出費は元投稿ごとにリアクションだけを引き継ぎます。既存のコマンド返信・前月超過・月末通知は維持します。適用後は旧版と新版を同時に稼働させないでください。
- 5分間隔、`SYNC_PAGE_SIZE = "5"` で再開します。編集・削除後の増減と月累計を確認します。権限エラー時は「リアクションの追加」を確認し、キューを削除せず次の試行を待ちます。ローカル計測では毎回25件の新着が続くと日次書き込み枠を超える見込みです。D1 の使用状況を見て調整してください。
- 送信待ちの確認には次の読み取り専用SQLを使えます。

```sql
SELECT count(*) AS pending_reactions FROM expense_changes WHERE reaction_due IS NOT NULL;
SELECT count(*) AS ungrouped_changes FROM expense_changes WHERE batch_id IS NOT NULL;
SELECT state, count(*) FROM discord_notifications WHERE notice_key GLOB 'summary:*' GROUP BY state;
```

## 8. 稼働中の環境でスラッシュコマンドを有効にする

通知の分離には `0008_expense_changes.sql` の適用が必要です。既存の16コマンドに定義変更はなく、登録済みなら再登録は不要です。既存の本番設定でも `AI_DAILY_LIMIT = "0"` を確認してください。従来の15種類が登録済みなら `/refresh` の追加だけが対象です。

1. セクション7の停止手順に従い、既存の本番 D1 の未適用分を `0008_expense_changes.sql` まで適用します。セクション3の `--config` 付きマイグレーションコマンドを使い、取得位置と既存データを引き継ぎます。
2. Discord Developer Portal の General Information で Application ID と Public Key を確認し、本番設定の `[vars]` に `DISCORD_APPLICATION_ID`、`DISCORD_PUBLIC_KEY`、`DISCORD_GUILD_ID`（対象サーバー ID）を設定します。既存の Bot トークンとチャンネル ID は引き続き本番のバインディングを使います。アプリを対象サーバーへ `applications.commands` スコープでインストール済みであることを確認します。[Discord Application Commands](https://docs.discord.com/developers/interactions/application-commands)
3. 本番設定の先頭で `compatibility_flags = ["fetch_redirect_error"]` を確認します。`workers_dev = true` にするか、Cloudflare のカスタムドメインを割り当て、公開 HTTPS URL を用意します。プレビューURLは無効のままにします。Worker を本番設定でデプロイし、Developer Portal の Interactions Endpoint URL に `https://<Worker のホスト>/interactions` を保存します。Discord の署名付き PING はメンテナンス中でも応答します。[Cloudflare Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) [Discord Interactions](https://docs.discord.com/developers/interactions/receiving-and-responding)
4. ローカルの `.dev.vars` に対象サーバーとアプリの ID を追加し、既存の対象チャンネル ID と Bot トークンを使って `npm.cmd run register:discord` を実行します。一覧を取得し、未登録・変更済みのコマンドだけを登録します。HTTP 429 では `retry_after` に従い同じリクエストを最大3回再試行します。上限到達時は追加登録を停止します。失敗時は表示されたコマンドと原因を確認して再実行してください。再取得した一覧で「登録確認 16/16」と終了コード0を確認してから次へ進みます。
5. 本番設定を `SYNC_ENABLED = "true"`、`crons = ["*/5 * * * *"]` にして再デプロイします。`/total` のカテゴリ指定、`/breakdown` の割合、`/compare` の差額、`/ranking` の順序、`/history` の6か月表示、`/search` の明細と添付が本人だけに表示されることを確認します。`/help`、`/categories`、通常出費と `/sync`・`/refresh` 共通の60秒制限、`/ask` の無効案内、2アカウントによる申請・承認・解除、対象外チャンネルでの拒否を確認します。直近の投稿を編集して `/sync`、過去の連携先の投稿を編集して `/refresh` で確認し、それぞれ `/total` を再実行します。対象外の投稿が拒否されることと、保存済みリンクで削除も反映されることを確認します。5分間隔の稼働後に D1 の書き込み件数と Worker の実行状況を確認します。
