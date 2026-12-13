import { discordApi, requestDiscord, validId } from "../src/discord.js";
import { slashCommands } from "../src/slash-commands.js";

const token = process.env.DISCORD_BOT_TOKEN?.trim();
const app = process.env.DISCORD_APPLICATION_ID?.trim();
const guild = process.env.DISCORD_GUILD_ID?.trim();
const channel = process.env.DISCORD_CHANNEL_ID?.trim();

try {
  if (!token || ![app, guild, channel].every(validId)) {
    throw new Error("Bot トークンとアプリ・サーバー・チャンネルのIDを設定してください。");
  }
  const target = await requestDiscord(token, `${discordApi}/channels/${channel}`);
  if (target.id !== channel || target.guild_id !== guild) {
    throw new Error("設定されたチャンネルは指定サーバーに属していません。");
  }
  const url = `${discordApi}/applications/${app}/guilds/${guild}/commands`;
  for (const command of slashCommands) {
    await requestDiscord(token, url, { method: "POST", body: { ...command, type: 1 } });
    console.log(`/${command.name} を登録しました。`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
