import { readdir, readFile } from "node:fs/promises";
import { getPlatformProxy } from "wrangler";
import { snowflakeAt } from "../src/discord.js";
import { syncPageSize } from "../src/discord-sync.js";
import worker from "../src/index.js";

// All data and upstream responses are synthetic. D1 persistence and remote bindings are disabled.
const platform = await getPlatformProxy({ persist: false, remoteBindings: false });
const db = platform.env.DB;
const channel = "100000000000000001";
const user = "100000000000000002";
const now = Date.parse("2027-07-10T00:00:00Z");
const priorDate = "2027-06-01T00:00:00.000Z";
const migrations = new URL("../migrations/", import.meta.url);
const originalFetch = globalThis.fetch;
let usage;
let listing;

function measureStatement(statement) {
  async function collect(action) {
    usage.d1_calls++;
    const result = await action();
    measureD1(result);
    return result;
  }
  return {
    statement,
    bind: (...args) => measureStatement(statement.bind(...args)),
    all: () => collect(() => statement.all()),
    run: () => collect(() => statement.run()),
    first: async () => (await collect(() => statement.all())).results[0] ?? null
  };
}

function measureD1({ meta }) {
  usage.statements++;
  usage.rows_read += meta.rows_read;
  usage.rows_written += meta.rows_written;
}

const measuredDb = {
  prepare: sql => measureStatement(db.prepare(sql)),
  async batch(statements) {
    usage.d1_calls++;
    const results = await db.batch(statements.map(entry => entry.statement));
    for (const result of results) measureD1(result);
    return results;
  }
};

const env = {
  DB: measuredDb, DISCORD_BOT_TOKEN: "mock", DISCORD_CHANNEL_ID: channel,
  AI_DAILY_LIMIT: "1", // Exercise the optional AI benchmark using only the mock below.
  AI: { async run() {
    usage.ai++;
    return { response: { operation: "top_item", period: "this_year", limit: 5 } };
  } }
};

function message(id, timestamp, content) {
  return { id, channel_id: channel, author: { id: user }, timestamp, content, type: 0 };
}

globalThis.fetch = async (value, options) => {
  const url = new URL(value);
  const route = `/api/v10/channels/${channel}/messages`;
  if (url.origin !== "https://discord.com" || !(url.pathname === route || url.pathname.startsWith(`${route}/`))) {
    throw new Error("Unexpected network request in local benchmark");
  }
  usage.discord++;
  if (options.method === "POST") return Response.json({ id: "100000000000000003", channel_id: channel });
  if (options.method === "PUT") return new Response(null, { status: 204 });
  if (url.pathname !== route) {
    const id = url.pathname.slice(route.length + 1);
    return Response.json(listing.find(entry => entry.id === id) ?? message(id, priorDate, "過去の買い物 100"));
  }
  const before = url.searchParams.get("before");
  const limit = Number(url.searchParams.get("limit"));
  const page = listing.filter(entry => before === null || BigInt(entry.id) < BigInt(before)).slice(0, limit);
  return Response.json(page);
};

async function cycle(rows, label, time) {
  usage = { "出費行数": rows, "場面": label, discord: 0, ai: 0, d1_calls: 0, statements: 0, rows_read: 0, rows_written: 0 };
  const started = performance.now();
  const cpu = process.cpuUsage();
  await worker.scheduled({ scheduledTime: time }, env);
  const used = process.cpuUsage(cpu);
  if (label !== "準備") console.log(JSON.stringify({
    ...usage, elapsed_ms: Math.round(performance.now() - started), node_cpu_ms: (used.user + used.system) / 1000
  }));
}

async function seed(count) {
  const tables = ["expense_changes", "expenses", "discord_messages", "discord_notifications", "discord_sync", "expense_questions", "expense_ai_usage"];
  await db.batch(tables.map(table => db.prepare(`DELETE FROM ${table}`)));
  const sequence = "WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < ?1)";
  await db.batch([
    db.prepare(`${sequence}
      INSERT INTO expenses (message_id, line_number, channel_id, user_id, expense_date, item, category, amount, posted_at)
      SELECT CAST(1000000000000010000 + n AS TEXT), 1, ?2, ?3,
        date('2027-01-01', (n % 180) || ' days'), '品目 ' || (n % 80), 'その他', 100, ?4 FROM seq
    `).bind(count, channel, user, priorDate),
    db.prepare(`${sequence}
      INSERT INTO discord_messages (message_id, channel_id, user_id, posted_at, revision, had_expenses, checked_at)
      SELECT CAST(1000000000000010000 + n AS TEXT), ?2, ?3, ?4, '2027-06-01T00:00:00.000000000Z', 1, 0 FROM seq
      UNION ALL
      SELECT CAST(1000000000000030000 + n AS TEXT), ?2, ?3, ?4, NULL, 0, 0 FROM seq
    `).bind(count, channel, user, Date.parse(priorDate))
  ]);
}

try {
  for (const name of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(name, migrations), "utf8");
    const statements = sql.split(";").map(statement => statement.trim()).filter(Boolean);
    await db.batch(statements.map(statement => db.prepare(statement)));
  }
  for (const count of [100, 1000, 10000]) {
    await seed(count);
    listing = [];
    await cycle(count, "準備", now);
    await cycle(count, "新着なし", now + 300_000);
    listing = Array.from({ length: syncPageSize }, (_, index) => {
      const timestamp = now + 600_000 - index;
      return message(snowflakeAt(timestamp), new Date(timestamp).toISOString(), "コーヒー 500");
    });
    await cycle(count, "新着25件と通常通知", now + 900_000);
    if (usage.discord < syncPageSize + 2) throw new Error("登録リアクションまたは集約通知が不足しています。");
    await cycle(count, "直近と過去を巡回", now + 1_200_000);
    const questionTime = now + 1_300_000;
    listing.unshift(message(snowflakeAt(questionTime), new Date(questionTime).toISOString(), "? 今年一番お金を使った品目は？"));
    await cycle(count, "AI質問と年内品目ランキング", now + 1_500_000);
    await seed(count);
    listing = [];
    env.SYNC_PAGE_SIZE = "5";
    await cycle(count, "準備", now);
    listing = Array.from({ length: 5 }, (_, index) => {
      const timestamp = now + 600_000 - index;
      return message(snowflakeAt(timestamp), new Date(timestamp).toISOString(), "本 趣味 500");
    });
    await cycle(count, "本番初期設定の新着5件", now + 900_000);
    delete env.SYNC_PAGE_SIZE;
  }
} finally {
  globalThis.fetch = originalFetch;
  await platform.dispose();
}
