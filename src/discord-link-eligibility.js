import { discordApi, requestDiscord, validId } from "./discord.js";

const administrator = 1n << 3n;
const viewChannel = 1n << 10n;
const sendMessages = 1n << 11n;
const manageThreads = 1n << 34n;
const sendInThreads = 1n << 38n;
const threadTypes = new Set([10, 11, 12]);

function permissionsFor(guild, member, channel) {
  const roles = new Set(member.roles);
  const isRole = role => role.id === guild.id || roles.has(role.id);
  let permissions = guild.roles.filter(isRole).reduce((bits, role) => bits | BigInt(role.permissions), 0n);
  if (guild.owner_id === member.user.id || (permissions & administrator) !== 0n) {
    return viewChannel | sendMessages | manageThreads | sendInThreads;
  }
  const overwrites = channel.permission_overwrites ?? [];
  const apply = entries => {
    const allow = entries.reduce((bits, entry) => bits | BigInt(entry.allow), 0n);
    const deny = entries.reduce((bits, entry) => bits | BigInt(entry.deny), 0n);
    permissions = (permissions & ~deny) | allow;
  };
  apply(overwrites.filter(entry => entry.type === 0 && entry.id === guild.id));
  apply(overwrites.filter(entry => entry.type === 0 && roles.has(entry.id) && entry.id !== guild.id));
  apply(overwrites.filter(entry => entry.type === 1 && entry.id === member.user.id));
  return permissions;
}

export function createLinkEligibility(env) {
  const token = env.DISCORD_BOT_TOKEN.trim();
  const channelId = env.DISCORD_CHANNEL_ID.trim();
  const path = `${discordApi}/channels/${channelId}`;
  let channelContext;
  const get = url => requestDiscord(token, url);
  async function loadContext() {
    const channel = await get(path);
    if (channel.id !== channelId) throw new Error("Unexpected Discord channel");
    if ([1, 3].includes(channel.type)) return { channel };
    if (!validId(channel.guild_id)) throw new Error("Invalid Discord guild");
    const guildUrl = `${discordApi}/guilds/${channel.guild_id}`;
    const guild = await get(guildUrl);
    if (guild.id !== channel.guild_id || !Array.isArray(guild.roles)) throw new Error("Invalid Discord guild");
    const thread = threadTypes.has(channel.type);
    if (thread && !validId(channel.parent_id)) throw new Error("Invalid Discord parent channel");
    const parent = thread ? await get(`${discordApi}/channels/${channel.parent_id}`) : channel;
    if (thread && (parent.id !== channel.parent_id || parent.guild_id !== channel.guild_id)) throw new Error("Invalid Discord parent channel");
    return { channel, guild, guildUrl, parent, thread };
  }

  return async (userId, now) => {
    if (!validId(userId)) return false;
    try {
      const { channel, guild, guildUrl, parent, thread } = await (channelContext ??= loadContext());
      const isHuman = user => user?.id === userId && !user.bot && !user.system;
      if (!guild) return Boolean(channel.recipients?.some(isHuman));
      if (!thread && ![0, 2, 5, 13].includes(channel.type)) return false;
      const member = await get(`${guildUrl}/members/${userId}`);
      if (!isHuman(member.user) || member.pending || !Array.isArray(member.roles)
        || Date.parse(member.communication_disabled_until) > Math.max(now, Date.now())) return false;
      const permissions = permissionsFor(guild, member, parent);
      const required = viewChannel | (thread ? sendInThreads : sendMessages);
      if ((permissions & required) !== required) return false;
      if (!thread || (permissions & manageThreads) !== 0n) return true;
      if (channel.thread_metadata?.locked && channel.thread_metadata.archived) return false;
      if (channel.type !== 12) return true;
      const membership = await get(`${path}/thread-members/${userId}`);
      return membership.user_id === userId;
    } catch (error) {
      if (error.status === 403 || error.status === 404) return false;
      throw error;
    }
  };
}
