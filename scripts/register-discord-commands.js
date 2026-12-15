import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { discordApi, requestDiscord, validId } from "../src/discord.js";
import { slashCommands } from "../src/slash-commands.js";

const maxRetries = 3;

// Compare the slash schema without Discord-generated IDs, versions or default values.
function definition(command) {
  return {
    name: command.name,
    description: command.description,
    options: (command.options ?? []).map(option => ({
      type: option.type,
      name: option.name,
      description: option.description,
      required: option.required ?? false,
      autocomplete: option.autocomplete ?? false,
      min_value: option.min_value,
      max_value: option.max_value,
      min_length: option.min_length,
      max_length: option.max_length,
      choices: (option.choices ?? []).map(({ name, value }) => ({ name, value }))
    }))
  };
}

export async function registerCommands(env, { wait = sleep, log = console.log } = {}) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const app = env.DISCORD_APPLICATION_ID?.trim();
  const guild = env.DISCORD_GUILD_ID?.trim();
  const channel = env.DISCORD_CHANNEL_ID?.trim();
  if (!token || ![app, guild, channel].every(validId)) {
    throw new Error("Bot トークンとアプリ・サーバー・チャンネルのIDを設定してください。");
  }

  // Node timers overflow above a signed 32-bit delay.
  async function delay(ms) {
    const limit = 2 ** 31 - 1;
    for (let left = ms; left > 0; left -= limit) await wait(Math.min(left, limit));
  }

  async function request(label, url, options) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await requestDiscord(token, url, options);
      } catch (error) {
        if (error.status !== 429 || attempt >= maxRetries) throw error;
        const ms = error.retryAfterMs;
        log(label + " HTTP 429: " + ms + "ms 待機後に再試行 " + (attempt + 1) + "/" + maxRetries);
        await delay(ms);
      }
    }
  }

  const target = await request("チャンネル確認", discordApi + "/channels/" + channel);
  if (target.id !== channel || target.guild_id !== guild) {
    throw new Error("設定されたチャンネルは指定サーバーに属していません。");
  }
  const url = discordApi + "/applications/" + app + "/guilds/" + guild + "/commands";
  async function list() {
    const commands = await request("一覧取得", url);
    if (!Array.isArray(commands)) throw new Error("コマンド一覧が不正です。");
    return new Map(commands.filter(c => c.type === 1).map(c => [c.name, definition(c)]));
  }

  const existing = await list();
  const failures = [];
  for (const command of slashCommands) {
    const label = "/" + command.name;
    if (isDeepStrictEqual(existing.get(command.name), definition(command))) {
      log(label + " スキップ（変更なし）");
      continue;
    }
    try {
      await request(label, url, { method: "POST", body: { ...command, type: 1 } });
      log(label + " 登録");
    } catch (error) {
      log(label + " 登録失敗: " + error.message);
      failures.push(label);
      if (error.status === 429) {
        log("再試行上限に到達。待機後に最終確認します。");
        await delay(error.retryAfterMs);
        break;
      }
    }
  }

  const final = await list();
  const mismatches = slashCommands.filter(c => !isDeepStrictEqual(final.get(c.name), definition(c)));
  for (const c of mismatches) log("/" + c.name + " 確認失敗（未登録または定義不一致）");
  log("登録確認 " + (slashCommands.length - mismatches.length) + "/" + slashCommands.length);
  if (failures.length || mismatches.length) {
    throw new Error("コマンド登録に失敗しました。上記の結果を確認してください。");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await registerCommands(process.env);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
