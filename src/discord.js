const api = "https://discord.com/api/v10";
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

export function snowflakeAt(time) {
  return ((BigInt(Math.max(0, time - discordEpoch))) << 22n).toString();
}

export function isNewer(id, other) {
  return BigInt(id) > BigInt(other);
}

function validId(id) {
  return typeof id === "string" && idPattern.test(id);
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
  const messagesPath = `${api}/channels/${channel}/messages`;

  async function request(url, individual = false) {
    let response;
    let body;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bot ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000)
      });
      body = await response.json().catch(() => null);
    } catch {
      throw new DiscordError();
    }
    if (individual && response.status === 404 && body?.code === 10008) return null;
    if (response.status === 429) {
      const seconds = Math.max(Number(body?.retry_after) || 0, Number(response.headers.get("Retry-After")) || 0);
      const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 300_000;
      throw new DiscordError(429, retryAfterMs);
    }
    if (!response.ok) throw new DiscordError(response.status);
    if (body === null) throw new Error("Discord API の応答を読み取れませんでした。");
    return body;
  }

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
      const messages = await request(`${messagesPath}?${query}`);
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
      const message = await request(`${messagesPath}/${id}`, true);
      if (message === null) return null;
      validateMessage(message);
      if (message.id !== id) throw new Error("Discord API が異なるメッセージを返しました。");
      return message;
    }
  };
}
