// D-4 in the console: saves submitted as command contract version 2 when
// NONBLOCKING_WRITES=on (config `nonblockingWrites`, off by default), for
// direct saves (performWrite) and the generation outbox's connection write,
// against the fake api over HTTP. Version 2 is answered 202 `pending` and read
// at its status URL with no version header; an explicit 400
// command-version-unsupported falls back once to version 1 with the same
// token, task, connection and key; nothing else falls back.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { start, userToken, type Harness } from "./harness";
import { createItem, generate, ok } from "./helpers";

let h: Harness;
let config: any;
let protocol: any;
let writes: any;
before(async () => {
  h = await start();
  config = await import("@graffiticode-app/core/config");
  protocol = await import("@graffiticode-app/core/generation-protocol");
  writes = await import("@graffiticode-app/core/writes");
});
after(async () => { config?.setCoreConfig(null); await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  await h.db.doc("system/generation-protocol").set({ minProtocol: 2 });
  protocol.resetProtocolFloorCache();
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
});
afterEach(() => config.setCoreConfig(null));

const nonblocking = (on: boolean) => config.setCoreConfig({ ...config.configFromEnv(), nonblockingWrites: on });

const alice = { token: userToken("alice") };
const saveKey = (itemId: string, taskId: string) =>
  `save:${createHash("sha256").update(`${itemId}|${taskId}|conn-1`).digest("hex")}`;
const posts = () => h.calls.filter(c => c.method === "POST" && c.path === "/command");
const reads = () => h.calls.filter(c => c.method === "GET" && c.path.startsWith("/command/"));
const compiles = () => h.calls.filter(c => c.method === "POST" && c.path === "/compile");
const versionOf = (c: { headers: Record<string, unknown> }) => c.headers["x-graffiticode-command-version"] ?? null;
const doc = async (path: string) => (await h.db.doc(path).get()).data();

const answer = (outcome: string, commandId = "cmd-1", status = 200) =>
  ({ status, body: { status: "success", data: { commandId, outcome, result: outcome === "completed" ? "available" : "none", statusUrl: `/command/${commandId}` }, error: null } });
const refused = (status: number, reason: string) =>
  ({ status, body: { status: "error", error: { code: status, message: "command refused", reason }, data: null } });
const UNSUPPORTED = { status: 400, body: { status: "error", error: { code: 400, message: "command refused", reason: "command-version-unsupported", detail: { version: "2" } }, data: null } };

// The api of a revision with version 2 on: 202 pending, then completed on its first read.
const v2Api = ({ method, version }: { method: string; version: string | null }) =>
  method === "POST" ? (version === "2" ? answer("pending", "cmd-1", 202) : answer("completed")) : answer("completed");
// The api of a revision without version 2: refuses it as unsupported, runs version 1 inline.
const v1OnlyApi = ({ method, version }: { method: string; version: string | null }) =>
  method === "POST" ? (version === null ? answer("completed") : UNSUPPORTED) : answer("completed");

// ---- direct saves (performWrite) ----

test("flag off (the default): a save is version 1, no version header", async () => {
  h.setCommand(v1OnlyApi);
  const item = await createItem(h, alice, { lang: "0176" });
  assert.equal(posts().length, 1);
  assert.equal(versionOf(posts()[0]), null);
  assert.equal(item.lastWrite.status, "ok");
});

test("flag off: a 400 command-version-unsupported is a failure, never a fallback", async () => {
  h.setCommand(() => UNSUPPORTED);
  const item = await createItem(h, alice, { lang: "0176" });
  assert.equal(posts().length, 1);
  assert.equal(item.lastWrite.status, "failed");
  assert.deepEqual(compiles(), []);
});

test("flag on: version 2 is answered 202 pending, read at its status URL with no version, and completes", async () => {
  nonblocking(true);
  h.setCommand(v2Api);
  const item = await createItem(h, alice, { lang: "0176" });
  assert.equal(posts().length, 1);
  assert.equal(versionOf(posts()[0]), "2");
  assert.deepEqual(posts()[0].body, { id: item.taskId, data: {}, connectionId: "conn-1", idempotencyKey: saveKey(item.id, item.taskId) });
  assert.equal(reads().length, 1);
  assert.equal(reads()[0].path, "/command/cmd-1");
  assert.equal(versionOf(reads()[0]), null);
  assert.equal(item.lastWrite.status, "ok");
  assert.equal((await doc(`users/alice/items/${item.id}`)).lastWrite.idempotencyKey, saveKey(item.id, item.taskId));
  assert.deepEqual(compiles(), []);
});

test("flag on: a partial command read after 202 is a checkable failure, as under version 1", async () => {
  nonblocking(true);
  h.setCommand(({ method }) => (method === "POST" ? answer("pending", "cmd-1", 202) : answer("partial")));
  const item = await createItem(h, alice, { lang: "0176" });
  assert.equal(item.lastWrite.status, "failed");
  assert.match(item.lastWrite.message, /the command is partial, read it at \/command\/cmd-1/);
  assert.equal(item.lastWrite.checkable, true);
});

test("flag on: an explicit 400 command-version-unsupported falls back once to version 1, the same request", async () => {
  nonblocking(true);
  h.setCommand(v1OnlyApi);
  const item = await createItem(h, alice, { lang: "0176" });
  const [first, second] = posts();
  assert.equal(posts().length, 2);
  assert.equal(versionOf(first), "2");
  assert.equal(versionOf(second), null, "the fallback sends no version header");
  assert.deepEqual(second.body, first.body, "same task, connection and key");
  assert.equal(second.body.idempotencyKey, saveKey(item.id, item.taskId));
  assert.equal(second.headers.authorization, first.headers.authorization, "same token");
  assert.equal(item.lastWrite.status, "ok");
});

test("flag on: the fallback happens once; a second unsupported answer is the save's failure", async () => {
  nonblocking(true);
  h.setCommand(() => UNSUPPORTED);
  const item = await createItem(h, alice, { lang: "0176" });
  assert.equal(posts().length, 2);
  assert.equal(item.lastWrite.status, "failed");
});

test("flag on: no fallback on a 5xx, another 400, another refusal, or a transport failure", async () => {
  nonblocking(true);
  const cases: [string, () => any][] = [
    ["503", () => refused(503, "policy-unavailable")],
    ["500", () => ({ status: 500, body: { status: "error", error: { code: 500, message: "internal" }, data: null } })],
    ["400 other", () => ({ status: 400, body: { status: "error", error: { code: 400, message: "a command needs an idempotency key" }, data: null } })],
    ["400 other reason", () => refused(400, "malformed")],
    ["403", () => refused(403, "not-granted")],
    ["409 key reused", () => refused(409, "idempotency-key-reused")],
    ["dropped", () => ({ status: 0, body: null, drop: true })],
  ];
  for (const [name, respond] of cases) {
    await h.resetFirestore();
    h.enablePolicy();
    h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
    h.setCommand(respond);
    const item = await createItem(h, alice, { lang: "0176" });
    assert.equal(posts().length, 1, `${name}: sent once`);
    assert.equal(versionOf(posts()[0]), "2", name);
    assert.equal(item.lastWrite.status, "failed", name);
    assert.deepEqual(compiles(), [], name);
  }
});

test("flag on: a command still pending after the polling budget reads as pending, after the same reads as version 1", async () => {
  nonblocking(true);
  h.setCommand(({ method }) => answer("pending", "cmd-p", method === "POST" ? 202 : 200));
  const item = await createItem(h, alice, { lang: "0176" });
  assert.equal(reads().length, writes.COMMAND_POLL_MS.length);
  assert.ok(reads().every(r => versionOf(r) === null));
  assert.equal(item.lastWrite.status, "failed");
  assert.match(item.lastWrite.message, /the command is pending, read it at \/command\/cmd-p/);
});

// ---- the generation outbox's connection write (effects.ts) ----

async function connectableItem() {
  const g = ok(await generate(h, alice, { lang: "0176" })).startCodeGeneration;
  const { generationId } = h.jobPayloads.at(-1);
  return { itemId: g.itemId, effectId: `${generationId}:connection_write` };
}

test("outbox, flag off: the connection write is version 1", async () => {
  h.setCommand(v1OnlyApi);
  const { itemId, effectId } = await connectableItem();
  assert.equal(posts().length, 1);
  assert.equal(versionOf(posts()[0]), null);
  assert.equal((await doc(`effects/${effectId}`)).state, "done");
  assert.equal((await doc(`users/alice/items/${itemId}`)).lastWrite.status, "ok");
});

test("outbox, flag on: the connection write is version 2, read to completion with the effect's key", async () => {
  nonblocking(true);
  h.setCommand(v2Api);
  const { itemId, effectId } = await connectableItem();
  const effect = await doc(`effects/${effectId}`);
  assert.equal(posts().length, 1);
  assert.equal(versionOf(posts()[0]), "2");
  assert.equal(posts()[0].body.idempotencyKey, effect.payload.idempotencyKey);
  assert.equal(reads().length, 1);
  assert.equal(versionOf(reads()[0]), null);
  assert.equal(effect.state, "done");
  assert.equal((await doc(`users/alice/items/${itemId}`)).lastWrite.status, "ok");
});

test("outbox, flag on: a 409 no-effects compiles the preview through the connection; the effect is done and records no effects, not a write", async () => {
  nonblocking(true);
  h.setCommand(({ method }) => (method === "POST" ? refused(409, "no-effects") : answer("completed")));
  const { itemId, effectId } = await connectableItem();
  const effect = await doc(`effects/${effectId}`);
  assert.equal(posts().length, 1);
  assert.equal(versionOf(posts()[0]), "2");
  assert.equal(reads().length, 0);
  assert.equal(compiles().length, 1);
  assert.equal(compiles()[0].body.idempotencyKey, effect.payload.idempotencyKey);
  assert.equal(effect.state, "done");
  const lastWrite = (await doc(`users/alice/items/${itemId}`)).lastWrite;
  assert.equal(lastWrite.status, "none");
  assert.equal(lastWrite.message, undefined);
});

test("outbox, flag on: a 409 commands-not-enabled still falls back to a compile that may write: ok", async () => {
  nonblocking(true);
  h.setCommand(({ method }) => (method === "POST" ? refused(409, "commands-not-enabled") : answer("completed")));
  const { itemId } = await connectableItem();
  assert.equal(compiles().length, 1);
  assert.equal((await doc(`users/alice/items/${itemId}`)).lastWrite.status, "ok");
});

test("outbox, flag on: 400 command-version-unsupported falls back once with the same token and key", async () => {
  nonblocking(true);
  h.setCommand(v1OnlyApi);
  const { itemId, effectId } = await connectableItem();
  const [first, second] = posts();
  assert.equal(posts().length, 2);
  assert.equal(versionOf(first), "2");
  assert.equal(versionOf(second), null);
  assert.deepEqual(second.body, first.body);
  assert.equal(second.headers.authorization, first.headers.authorization);
  assert.equal(second.body.idempotencyKey, (await doc(`effects/${effectId}`)).payload.idempotencyKey);
  assert.equal((await doc(`users/alice/items/${itemId}`)).lastWrite.status, "ok");
});

test("outbox, flag on: a 503 or a transport failure doesn't fall back", async () => {
  nonblocking(true);
  for (const respond of [() => refused(503, "policy-unavailable"), () => ({ status: 0, body: null, drop: true as const })]) {
    await h.resetFirestore();
    await h.db.doc("system/generation-protocol").set({ minProtocol: 2 });
    protocol.resetProtocolFloorCache();
    h.enablePolicy();
    h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
    h.setCommand(respond);
    const { itemId } = await connectableItem();
    assert.equal(posts().length, 1);
    assert.equal(versionOf(posts()[0]), "2");
    assert.equal((await doc(`users/alice/items/${itemId}`)).lastWrite.status, "failed");
  }
});
