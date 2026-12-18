import { discordApi, DiscordError, requestDiscord, validId } from "./discord.js";

export function escapeDiscordText(value) {
  return value.replace(/[\\`*_~|>\[\]()]/g, "\\$&");
}

export function createDiscordOutput(env) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const channel = env.DISCORD_CHANNEL_ID?.trim();
  if (!token || !validId(channel)) throw new Error("Discord の送信先チャンネルとトークンを確認してください。");
  const url = `${discordApi}/channels/${channel}/messages`;

  async function send({ content, embeds, attachment, notifyUser, silent }, key, reference) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    const nonce = Array.from(digest.slice(0, 12), byte => byte.toString(16).padStart(2, "0")).join("");
    const payload = { content, embeds, nonce, enforce_nonce: true, allowed_mentions: { parse: [], replied_user: false } };
    if (silent) payload.flags = 4096; // SUPPRESS_NOTIFICATIONS
    if (validId(notifyUser)) payload.allowed_mentions.users = [notifyUser];
    if (reference) payload.message_reference = { message_id: reference, channel_id: channel, fail_if_not_exists: true };
    let body = payload;
    if (attachment) {
      body = new FormData();
      payload.attachments = [{ id: 0, filename: "expenses.txt" }];
      body.set("payload_json", JSON.stringify(payload));
      body.set("files[0]", new Blob([attachment], { type: "text/plain;charset=UTF-8" }), "expenses.txt");
    }
    const result = await requestDiscord(token, url, { method: "POST", body });
    if (!validId(result?.id) || result.channel_id !== channel) throw new DiscordError();
    return result.id;
  }

  return {
    sendMessage: (message, key) => send(message, key),
    reply(messageId, message, key) {
      if (!validId(messageId)) throw new Error("返信先のメッセージIDが不正です。");
      return send(message, key, messageId);
    },
    async addReaction(messageId, emoji) {
      if (!validId(messageId) || !emoji) throw new Error("リアクションのメッセージIDまたは絵文字が不正です。");
      await requestDiscord(token, `${url}/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
        { method: "PUT", emptyResponse: true });
    }
  };
}
