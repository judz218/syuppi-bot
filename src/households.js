import { validId } from "./discord.js";

const requestLifetime = 24 * 60 * 60 * 1000;
const consent = "承認すると、紐づけ後のグループ全員が互いの過去の出費を含む集計と明細を参照できます。";
export const householdHelp = {
  embeds: [{
    fields: [
      {
        name: "出費を記録する",
        value: [
          "`（日付） 品目 （カテゴリ） 金額`",
          "括弧内は省略できます。括弧は入力不要です。",
          "例　`カフェ 800`、`昨日 カフェ 趣味 800`",
          "`/categories` カテゴリ名と入力できる別名を確認する",
          "`/sync` 新着と直近24時間の投稿を確認する",
          "`/refresh` メッセージリンクで1件を再確認する"
        ].join("\n")
      },
      {
        name: "出費を確認する",
        value: [
          "`/total` 期間・カテゴリ別の合計を見る",
          "`/breakdown` カテゴリ別の金額と割合を見る",
          "`/compare` 2か月を比較する（標準は今月と先月）",
          "`/ranking` 品目別の合計を見る（標準は上位5件）",
          "`/history` 月別の推移を見る（標準は直近6か月）",
          "`/search` 品目・期間・カテゴリで明細を探す",
          "`/ask` AIに質問する（有効時のみ）",
          "`/help` または `!help` 使い方を表示する"
        ].join("\n")
      },
      {
        name: "アカウント管理",
        value: [
          "`/link` または `!link @ユーザー` 紐づけを申請する",
          "`/accept` または `!accept [@申請元]` 申請を承認する",
          "`/reject` または `!reject [@申請元]` 申請を拒否する",
          "`/accounts` または `!accounts` 連携中の一覧を見る",
          "`/unlink` または `!unlink` 自分の紐づけを解除する",
          "",
          "申請は24時間有効です。申請先にはこのチャンネルへの投稿権限が必要です。",
          consent
        ].join("\n")
      },
      {
        name: "自動通知",
        value: [
          "累計通知　保存済みの投稿にチェックマークを付け、同期ごとに増減額と月累計をまとめます。",
          "前月超過　今月の累計が前月の合計を超えると月1回お知らせします。",
          "月末レポート　月初に前月の合計とカテゴリ別の内訳をお届けします。"
        ].join("\n")
      }
    ]
  }]
};

export async function accountList(db, channel, user) {
  const scope = await householdScope(db, channel, user);
  return scope.group
    ? [`紐づけ済み（${scope.users.length}アカウント）`, ...scope.users.map(id => `<@${id}>`)].join("\n")
    : "このアカウントは未連携です。";
}

export function readCommand(message) {
  const match = /^!(link|accept|reject|accounts|unlink|help)(?:\s+([\s\S]*))?$/u.exec(message.content.trim());
  if (!match) return null;
  const [, operation, argument] = match;
  const mentioned = /^<@!?(\d+)>$/.exec(argument ?? "")?.[1];
  const target = validId(mentioned) ? mentioned : null;
  const optional = operation === "accept" || operation === "reject";
  const needsTarget = operation === "link";
  const invalid = needsTarget ? !target : argument !== undefined && (!optional || !target);
  const ineligible = needsTarget && message.mentions?.some(user => user.id === target && (user.bot || user.system));
  return { id: message.id, channel: message.channel_id, user: message.author.id,
    operation: invalid || ineligible ? "invalid" : operation, target, posted: Date.parse(message.timestamp) };
}

export async function enqueueCommands(db, commands) {
  if (!commands.length) return;
  await db.prepare(`
    INSERT OR IGNORE INTO household_commands (message_id, channel_id, user_id, operation, target_id, posted_at)
    SELECT json_extract(value, '$.id'), json_extract(value, '$.channel'), json_extract(value, '$.user'),
      json_extract(value, '$.operation'), json_extract(value, '$.target'), json_extract(value, '$.posted')
    FROM json_each(?)
  `).bind(JSON.stringify(commands)).run();
}

export const groupFor = (channel, user) => `(
  SELECT group_id FROM household_members WHERE channel_id = ${channel} AND user_id = ${user}
)`;

export async function householdScope(db, channel, user) {
  const { results } = await db.prepare(`
    SELECT user_id, group_id FROM household_members
    WHERE channel_id = ?1 AND group_id = ${groupFor("?1", "?2")}
    ORDER BY user_id
  `).bind(channel, user).all();
  return { group: results[0]?.group_id ?? null, users: results.length ? results.map(row => row.user_id) : [user] };
}

const pending = `SELECT message_id FROM household_commands WHERE channel_id = ?1 AND processed_token IS NULL
  AND interaction = 0
  ORDER BY length(message_id), message_id LIMIT 1`;

async function commandPlan(db, command, now, canLink) {
  const { channel_id: channel, user_id: user, operation, target_id: target, posted_at: posted } = command;
  if (operation === "help") return { help: true };
  if (operation === "invalid") return { reply: "コマンドの形式を確認してください。使い方は !help で確認できます。" };

  if (operation === "link") {
    if (target === user) return { reply: "自分自身には申請できません。" };
    const facts = await db.prepare(`
      SELECT ${groupFor("?1", "?3")} AS own_group, ${groupFor("?1", "?2")} AS other_group,
        EXISTS (SELECT 1 FROM household_requests WHERE channel_id = ?1 AND expires_at > ?4 AND
          ((requester = ?3 AND recipient = ?2) OR (requester = ?2 AND recipient = ?3))) AS duplicate
    `).bind(channel, target, user, now).first();
    if (facts.own_group && facts.other_group) return { reply: facts.own_group === facts.other_group
      ? "すでに同じグループです。" : "複数人のグループ同士は統合できません。" };
    if (facts.duplicate) return { reply: "すでに有効な申請があります。" };
    if (posted + requestLifetime <= now) return { reply: "申請の有効期限が切れています。再申請してください。" };
    if (!await canLink(target, now)) return { reply: "申請先はこのチャンネルに投稿できる一般ユーザーではありません。" };
    const instructions = command.interaction
      ? `<@${target}> に <@${user}> から紐づけ申請が届きました。申請先本人は24時間以内に /accept または /reject を実行できます（!accept <@${user}> ／ !reject <@${user}> も使えます）。`
      : `<@${target}> に紐づけを申請しました。申請先本人は24時間以内に !accept <@${user}> または !reject <@${user}> を投稿してください。`;
    return { request: target, reply: `${instructions}\n${consent}` };
  }

  if (operation === "accounts") return { accounts: true };
  const own = await householdScope(db, channel, user);
  if (operation === "unlink") return own.group ? {
    leave: own, reply: "自分のアカウントの紐づけを解除しました。元の投稿者ごとに集計されます。"
  } : { reply: "このアカウントは未連携です。" };

  const { results } = await db.prepare(`
    SELECT request.requester, notice.sent_at AS disclosed_at
    FROM household_requests AS request
    LEFT JOIN discord_notifications AS notice ON notice.notice_key = 'command:' || request.request_message_id AND notice.state = 'sent'
    WHERE request.channel_id = ?1 AND recipient = ?2 AND expires_at > ?3 AND requested_at <= ?4
      AND (?5 IS NULL OR requester = ?5)
    LIMIT 2
  `).bind(channel, user, now, posted, target).all();
  if (!results.length) return { reply: "あなた宛ての有効な申請がありません。" };
  if (results.length > 1) return { reply: `申請元を指定してください。/${operation} または !${operation} @申請元` };
  const requester = results[0].requester;
  if (operation === "reject") return { requester, reply: "紐づけ申請を拒否しました。" };
  if (results[0].disclosed_at == null || results[0].disclosed_at > posted) {
    return { reply: "過去の出費の共有について記載した申請返信を確認してから、もう一度 /accept または !accept を実行してください。" };
  }
  const other = await householdScope(db, channel, requester);
  if (own.group && other.group) return { requester, reply: "現在のグループ構成では承認できません。再申請してください。" };
  return { join: { group: own.group ?? other.group ?? command.message_id, users: [user, requester],
    affected: [...new Set([...own.users, ...other.users])] }, reply: "アカウントを紐づけました。過去の出費を含めて合算します。" };
}

async function commitPlan(db, command, plan, version, now) {
  const { channel_id: channel, user_id: user, message_id: id, posted_at: posted } = command;
  const token = crypto.randomUUID();
  const guard = "EXISTS (SELECT 1 FROM household_commands WHERE message_id = ? AND processed_token = ?)";
  const statements = [db.prepare(`
    UPDATE household_commands SET processed_token = ?2
    WHERE message_id = ?3 AND processed_token IS NULL AND (interaction = 1 OR message_id = (${pending}))
      AND coalesce((SELECT version FROM household_versions WHERE channel_id = ?1), 0) = ?4
  `).bind(channel, token, id, version)];
  const add = (sql, ...values) => statements.push(db.prepare(sql).bind(...values, id, token));
  if (plan.request) add(`
    INSERT INTO household_requests SELECT ?, ?, ?, ?, ?, ? WHERE ${guard}
    ON CONFLICT (channel_id, requester, recipient) DO UPDATE SET
      request_message_id = excluded.request_message_id, requested_at = excluded.requested_at, expires_at = excluded.expires_at
  `, channel, user, plan.request, id, posted, posted + requestLifetime);
  if (plan.requester) add(`
    DELETE FROM household_requests WHERE channel_id = ? AND requester = ? AND recipient = ? AND ${guard}
  `, channel, plan.requester, user);
  if (plan.join) {
    add(`
      INSERT INTO household_groups SELECT ?, ? WHERE ${guard}
      ON CONFLICT (channel_id, group_id) DO NOTHING
    `, channel, plan.join.group);
    add(`
      INSERT INTO household_members SELECT ?, value, ? FROM json_each(?) WHERE ${guard}
      ON CONFLICT (channel_id, user_id) DO NOTHING
    `, channel, plan.join.group, JSON.stringify(plan.join.users));
  }
  if (plan.leave) {
    const dissolve = plan.leave.users.length === 2;
    add(`
      DELETE FROM household_members WHERE channel_id = ? AND group_id = ? AND (user_id = ? OR ?) AND ${guard}
    `, channel, plan.leave.group, user, Number(dissolve));
    if (dissolve) add("DELETE FROM household_groups WHERE channel_id = ? AND group_id = ? AND " + guard, channel, plan.leave.group);
  }
  if (plan.join || plan.leave) {
    const affected = JSON.stringify(plan.join?.affected ?? plan.leave.users);
    add(`
      WITH affected AS (SELECT value FROM json_each(?))
      DELETE FROM household_requests WHERE channel_id = ? AND
        (requester IN affected OR recipient IN affected) AND ${guard}
    `, affected, channel);
    add("DELETE FROM household_report_scan WHERE channel_id = ? AND " + guard, channel);
  }
  add(`
    INSERT INTO household_versions SELECT ?, 1 WHERE ${guard}
    ON CONFLICT (channel_id) DO UPDATE SET version = version + 1
  `, channel);
  add(`
    INSERT INTO discord_notifications (notice_key, channel_id, user_id, kind, message_id, payload, available_at, state)
    SELECT ?, ?, ?, 'registration', ?, ?, ?, ? WHERE ${guard}
  `, `command:${id}`, channel, user, id, JSON.stringify({
    help: plan.help, commandReply: plan.reply ?? null, accounts: plan.accounts, invite: Boolean(plan.request), interaction: Boolean(command.interaction)
  }), now, command.interaction && !plan.request ? "skipped" : "pending");
  const [result] = await db.batch(statements);
  return result.meta.changes === 1;
}

export async function processHouseholdInteraction(db, { id, channel_id, user_id, operation, target_id, posted_at }, now, canLink) {
  if (operation === "accounts") return { commandReply: await accountList(db, channel_id, user_id) };
  await db.prepare(`
    INSERT INTO household_commands (message_id, channel_id, user_id, operation, target_id, posted_at, interaction)
    VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT (message_id) DO NOTHING
  `).bind(id, channel_id, user_id, operation, target_id, posted_at).run();
  for (let attempt = 0; attempt < 3; attempt++) {
    const command = await db.prepare(`
      SELECT household_commands.*, coalesce(household_versions.version, 0) AS version
      FROM household_commands LEFT JOIN household_versions USING (channel_id)
      WHERE message_id = ? AND interaction = 1
    `).bind(id).first();
    if (!command) throw new Error("Missing interaction command");
    if (!command.processed_token) {
      const plan = await commandPlan(db, command, now, canLink);
      if (!await commitPlan(db, command, plan, command.version, now)) continue;
    }
    const result = await db.prepare("SELECT payload FROM discord_notifications WHERE notice_key = ?")
      .bind(`command:${id}`).first();
    return JSON.parse(result.payload);
  }
  return { commandReply: "別のアカウント操作と重なりました。もう一度お試しください。" };
}

export async function processHouseholdCommands(db, channel, now, canLink, limit = 2) {
  for (let index = 0; index < limit; index++) {
    const command = await db.prepare(`
      SELECT household_commands.*, coalesce(household_versions.version, 0) AS version
      FROM household_commands LEFT JOIN household_versions USING (channel_id)
      WHERE message_id = (${pending})
    `).bind(channel).first();
    if (!command) return;
    const plan = await commandPlan(db, command, now, canLink);
    if (!await commitPlan(db, command, plan, command.version, now)) return;
  }
}
