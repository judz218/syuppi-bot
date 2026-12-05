import { processDiscord } from "./src/index.js";
import { DiscordError } from "./src/discord.js";

try {
  await processDiscord(process.env);
} catch (error) {
  console.error(error instanceof DiscordError ? error.message : "Discord を確認できませんでした。.dev.vars の設定を確認してください。");
  process.exitCode = 1;
}
