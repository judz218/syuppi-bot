export const discordApi = "https://discord.com/api/v10";
const discordEpoch = 1420070400000;
const idPattern = /^[1-9]\d{16,19}$/;
export const pageSize = 50;

export class DiscordError extends Error {
  constructor(status, retryAfterMs) {
    super(status ? `Discord API HTTP ${status}` : "Discord API と通信できませんでした。");
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function retryableDiscordStatus(status) {
  return !status || status === 408 || status === 429 || status >= 500;
}

export function snowflakeAt(time) {
  return ((BigInt(Math.max(0, time - discordEpoch))) << 22n).toString();
}

export function isNewer(id, other) {
  return BigInt(id) > BigInt(other);
}

export function validId(id) {
  return typeof id === "string" && idPattern.test(id);
}

export async function requestDiscord(token, url, { method = "GET", body, allowMissing = false, emptyResponse = false } = {}) {
  const headers = { Authorization: `Bot ${token}` };
  let payload = body;
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let response;
  let data;
  try {
    response = await fetch(url, { method, body: payload, headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (emptyResponse && response.status === 204) return null;
    data = await response.json().catch(() => null);
  } catch {
    throw new DiscordError();
  }
  if (allowMissing && response.status === 404 && data?.code === 10008) return null;
  if (response.status === 429) {
    const seconds = Math.max(Number(data?.retry_after) || 0, Number(response.headers.get("Retry-After")) || 0);
    const delay = Math.ceil(seconds * 1000);
    const retryAfterMs = Number.isSafeInteger(delay) && delay > 0 && Date.now() + delay < 8.64e15 ? delay : 300_000;
    throw new DiscordError(429, retryAfterMs);
  }
  if (!response.ok) throw new DiscordError(response.status);
  if (data === null) throw new DiscordError();
  return data;
}

export function createDiscordClient(env) {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  const channel = env.DISCORD_CHANNEL_ID?.trim();
  const users = (env.DISCORD_ALLOWED_USER_IDS ?? "").split(",").map(id => id.trim());
  if (!token || !validId(channel) || !users.every(validId)) {
    throw new Error(".dev.vars のトークン、チャンネルID、許可ユーザーIDを確認してください。");
  }
  const allowedUsers = new Set(users);
  const canRead = message => message.channel_id === channel && allowedUsers.has(message.author?.id)
    && !message.author.bot && !message.webhook_id && (message.type === 0 || message.type === 19);
  const messagesPath = `${discordApi}/channels/${channel}/messages`;

  function validateMessage(message) {
    if (!message || !validId(message.id) || message.channel_id !== channel
      || (canRead(message) && (typeof message.content !== "string"
        || !Number.isFinite(Date.parse(message.timestamp))
        || (message.edited_timestamp != null && !Number.isFinite(Date.parse(message.edited_timestamp)))))) {
      throw new Error("Discord API のメッセージ応答が不正です。");
    }
  }

  return {
    channel,
    users,
    canRead,
    async list({ before, limit = pageSize } = {}) {
      const query = new URLSearchParams({ limit });
      if (before !== undefined && before !== null) query.set("before", before);
      const messages = await requestDiscord(token, `${messagesPath}?${query}`);
      if (!Array.isArray(messages) || messages.length > limit) {
        throw new Error("Discord API の一覧応答が不正です。");
      }
      let upper = before;
      for (const message of messages) {
        validateMessage(message);
        if (upper != null && !isNewer(upper, message.id)) {
          throw new Error("Discord API のページ位置が進みませんでした。");
        }
        upper = message.id;
      }
      return messages;
    },
    async get(id) {
      if (!validId(id)) throw new Error("D1 のメッセージIDが不正です。");
      const message = await requestDiscord(token, `${messagesPath}/${id}`, { allowMissing: true });
      if (message === null) return null;
      validateMessage(message);
      if (message.id !== id) throw new Error("Discord API が異なるメッセージを返しました。");
      return message;
    }
  };
}
