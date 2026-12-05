import { parseArgs } from "node:util";
import { getPlatformProxy } from "wrangler";
import { historyPeriod, importDiscordHistory } from "./src/discord-history.js";

let platform;
try {
  const { values } = parseArgs({ options: {
    from: { type: "string" },
    to: { type: "string" },
    "dry-run": { type: "boolean" },
    help: { type: "boolean" }
  } });
  if (values.help) {
    console.log("npm run import:discord -- [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--dry-run]");
  } else {
    const { from, to, "dry-run": dryRun = false } = values;
    historyPeriod(from, to);
    if (!dryRun) platform = await getPlatformProxy({ persist: true, remoteBindings: false });
    const counts = await importDiscordHistory({ ...process.env, DB: platform?.env.DB }, { from, to, dryRun });
    console.log(`${dryRun ? "ドライラン" : "取り込み"}: 取得 ${counts.pages} ページ、対象投稿 ${counts.messages} 件、出費行 ${counts.expenseLines} 件、保存・更新 ${counts.writtenLines} 行`);
    if (!dryRun && counts.pages === 0) console.log("取得結果が空です。対象期間とチャンネルのメッセージ履歴閲覧権限を確認してください。");
  }
} catch (error) {
  console.error(error.message);
  if (error.retryAfterMs) console.error(`少なくとも ${Math.ceil(error.retryAfterMs / 1000)} 秒後に再実行してください。`);
  process.exitCode = 1;
} finally {
  await platform?.dispose();
}
