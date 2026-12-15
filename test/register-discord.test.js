import test from "node:test";
import assert from "node:assert/strict";
import { registerCommands } from "../scripts/register-discord-commands.js";
import { slashCommands } from "../src/slash-commands.js";

const id = "123456789012345678";
const env = { DISCORD_BOT_TOKEN: "test", DISCORD_APPLICATION_ID: id, DISCORD_GUILD_ID: id, DISCORD_CHANNEL_ID: id };
const all = slashCommands.map(c => ({ ...c, type: 1, id, version: id,
  options: (c.options ?? []).map(o => ({ required: false, autocomplete: false, ...o }))
}));

function setup(t, initial, status = [], persist = true) {
  const commands = new Map(initial.map(c => [c.name, c]));
  const posts = [], waits = [], logs = [];
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url, { method, body }) => {
    if (url.endsWith("/channels/" + id)) return Response.json({ id, guild_id: id });
    if (method === "GET") {
      reads++;
      return Response.json([...commands.values()]);
    }
    const command = JSON.parse(body);
    posts.push(command.name);
    const code = status.shift();
    if (code) return Response.json({ retry_after: 1.25 }, { status: code });
    if (persist) commands.set(command.name, command);
    return Response.json(command);
  });
  return { posts, waits, logs, reads: () => reads,
    run: () => registerCommands(env, { wait: ms => waits.push(ms), log: line => logs.push(line) }) };
}

test("resume after accept and retry only the interrupted request on 429", async t => {
  const api = setup(t, all.filter(c => ["sync", "ask", "total", "link", "accept"].includes(c.name)), [429]);
  await api.run();
  assert.deepEqual(api.posts, ["breakdown", "breakdown", "compare", "ranking", "history", "search", "reject", "accounts", "unlink", "help", "categories"]);
  assert.deepEqual(api.waits, [1250]);
  assert.equal(api.reads(), 2);
  assert.equal(api.logs.filter(s => s.includes("スキップ")).length, 5);
  assert.equal(api.logs.at(-1), "登録確認 15/15");
});

test("upgrade ten commands by changing total and adding five reports", async t => {
  const old = structuredClone(all.filter(c => !["breakdown", "compare", "ranking", "history", "search"].includes(c.name)));
  old.find(c => c.name === "total").options.pop();
  const api = setup(t, old);
  await api.run();
  assert.deepEqual(api.posts, ["total", "breakdown", "compare", "ranking", "history", "search"]);
  assert.equal(api.logs.at(-1), "登録確認 15/15");
});

test("unchanged commands need no writes", async t => {
  const api = setup(t, all);
  await api.run();
  assert.deepEqual(api.posts, []);
  assert.equal(api.reads(), 2);
});

test("changed choices and same-name context commands need updates", async t => {
  const changed = all.map(command => structuredClone(command));
  changed[2].options[0].choices[0].value = "old";
  changed.find(c => c.name === "help").type = 2;
  changed.find(c => c.name === "ranking").options.at(-1).max_value = 10;
  const api = setup(t, changed);
  await api.run();
  assert.deepEqual(api.posts, ["total", "ranking", "help"]);
});

test("persistent 429 stops writes after three retries", async t => {
  const api = setup(t, all.filter(c => c.name !== "reject"), Array(5).fill(429));
  await assert.rejects(api.run(), /失敗/);
  assert.deepEqual(api.posts, Array(4).fill("reject"));
  assert.ok(api.logs.some(s => s.includes("/reject 登録失敗")));
});

test("403 is reported without retry", async t => {
  const api = setup(t, all.filter(c => c.name !== "help"), [403]);
  await assert.rejects(api.run(), /失敗/);
  assert.deepEqual(api.posts, ["help"]);
  assert.deepEqual(api.waits, []);
});

test("final check detects missing categories even with fifteen entries", async t => {
  const api = setup(t, [...all.slice(0, -1), { ...all.at(-1), name: "other" }], [], false);
  await assert.rejects(api.run(), /失敗/);
  assert.equal(api.logs.at(-1), "登録確認 14/15");
});
