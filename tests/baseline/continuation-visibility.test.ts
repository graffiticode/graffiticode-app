// Continuation destinations in ordinary reads (core/src/continuation-locks.ts
// isHiddenDestination): hidden while pending or finalizing, and for good once cancelled,
// across every item reader and its console (GraphQL), MCP and REST consumers. Sources stay
// visible. Visibility follows the stored state, flag on or off. The real continuations here
// run against the graffiticode api's routes and store from the pinned snapshot (c4-api.ts),
// each store in its own emulator project.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { ok } from "./helpers";
import { startC4Api, accessToken, serviceToken, AUDIENCE, CONSOLE_SA, type C4Api } from "./c4-api";

let h: Harness;
let api: C4Api;
let core: any;
let parseCode: any;
let app: any;
let tools: any;

before(async () => {
  h = await start();
  api = await startC4Api({ freePlanUid: TRIAL_UID });
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/respondent-session")),
    ...(await import("@graffiticode-app/core/continuation-client")),
    ...(await import("@graffiticode-app/core/continuation-driver")),
    ...(await import("@graffiticode-app/core/continuation-locks")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
  process.env.GRAFFITICODE_CONSOLE_URL = `${h.consoleOrigin}/api`;
  process.env.GRAFFITICODE_API_URL = h.backendOrigin;
  process.env.OPENAPI_PUBLIC_URL = "https://openapi.test/v1";
  app = (await import("../../packages/openapi-server/src/app.ts")).createApp();
  tools = await import("../../packages/mcp-server/src/tools");
});
after(async () => { await api?.stop(); await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore(); await seedRecipients();
  await api.reset();
  await api.setBarrier("production", "open");
  process.env.RESPONDENT_SESSIONS = "on";
});
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["parks"]]]..';
const fold = async (itemId: string) => {
  const r = await parseCode({ lang: "0182", src: PROGRAM, publicValues: { itemId } });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const BOB = { token: userToken("bob") };
const bob = { uid: "bob", token: userToken("bob") };
const ref = (uid: string, id: string) => h.db.doc(`users/${uid}/items/${id}`);

// Bob's items: three visible (one a continuing source, one a read-only source), one archived,
// and destinations in each hidden state, interleaved by `updated` so a page would meet them.
const LOCKS: Record<string, { state: string } | null> = {
  "v-plain": null,
  "v-continuing": { state: "continuing" },
  "v-readonly": { state: "read-only" },
  "v-archived": null,
  "h-pending": { state: "pending" },
  "h-finalizing": { state: "finalizing" },
  "h-cancelled": { state: "cancelled" },
};
const ORDER = ["h-pending", "v-plain", "h-finalizing", "v-continuing", "h-cancelled", "v-readonly", "v-archived"];
const seedMix = async () => {
  for (const [i, id] of ORDER.entries()) {
    const code = await fold(id);
    const hidden = id.startsWith("h-");
    await ref("bob", id).set({
      id, name: `name-${id}`, lang: "0182", mark: id === "v-archived" ? 5 : 1, help: "[]", isPublic: false,
      // A hidden destination is the only "mcp" item: its client tag must not show.
      client: id === "h-pending" ? "mcp" : "console", upstreamLangs: [],
      created: 1000 + i, updated: 2000 - i,
      // Destinations have no task until they're unlocked and read.
      taskId: hidden ? null : h.addTask({ lang: "0182", code }), code, respondentSession: id,
      ...(LOCKS[id] ? { continuation: { ...LOCKS[id], opId: `op-${id}`, namespace: "production" } } : {}),
    });
  }
};
const VISIBLE = ["v-plain", "v-continuing", "v-readonly", "v-archived"];
const LISTED = ["v-plain", "v-continuing", "v-readonly"]; // not archived
const HIDDEN = ["h-pending", "h-finalizing", "h-cancelled"];
const sorted = (xs: string[]) => [...xs].sort();

const rest = (path: string) => app.request(`http://x/v1${path}`, { headers: { Authorization: `Bearer ${userToken("bob")}` } });
const restIds = async (limit: number) => {
  const ids: string[] = [];
  const pages: number[] = [];
  let cursor: string | null = null;
  do {
    const res = await rest(`/items?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json();
    pages.push(body.data.length);
    ids.push(...body.data.map((d: any) => d.id));
    cursor = body.next_cursor;
  } while (cursor);
  return { ids, pages };
};
const mcpGet = (id: string) => tools.handleToolCall({ auth: { type: "firebase", token: userToken("bob"), source: "raw" }, clientKind: "baseline" }, "get_item", { item_id: id });
const taskPosts = () => h.calls.filter(c => c.method === "POST" && c.path === "/task").length;

// Every reader and consumer, against the expected visible set.
const assertReaders = async () => {
  // Core readers.
  assert.deepEqual(sorted((await core.getItems({ auth: bob, lang: "0182" })).map((i: any) => i.id)), sorted(VISIBLE));
  assert.deepEqual(sorted((await core.getItems({ auth: bob, lang: "0182", mark: 1 })).map((i: any) => i.id)), sorted(LISTED));
  assert.deepEqual(sorted(await core.getItemNames({ auth: bob, lang: "0182" })), sorted(VISIBLE.map(id => `name-${id}`)));
  assert.deepEqual(await core.getItemClientTags({ auth: bob, lang: "0182" }), ["console"]);
  assert.deepEqual(await core.countItems({ auth: bob, langs: ["0182"] }), [{ lang: "0182", count: LISTED.length }]);
  const all = await core.listItemSummaries({ auth: bob, lang: "0182", offset: 0, limit: 100 });
  assert.equal(all.total, LISTED.length);
  assert.deepEqual(all.items.map((i: any) => i.id), ["v-plain", "v-continuing", "v-readonly"]);
  // Hidden items take no page slot: every page but the last is full.
  for (const limit of [1, 2]) {
    const pages = [];
    for (let offset = 0; offset < all.total; offset += limit) pages.push(await core.listItemSummaries({ auth: bob, lang: "0182", offset, limit }));
    assert.deepEqual(pages.flatMap(p => p.items.map((i: any) => i.id)), all.items.map((i: any) => i.id));
    for (const p of pages.slice(0, -1)) assert.equal(p.items.length, limit);
  }
  // The console's GraphQL.
  const g = ok(await h.gql(`query { items(lang:"0182"){ id } itemCounts(langs:["0182"]){ lang count } itemNames(lang:"0182") itemClientTags(lang:"0182") }`, {}, BOB));
  assert.deepEqual(sorted(g.items.map((i: any) => i.id)), sorted(VISIBLE));
  assert.deepEqual(g.itemCounts, [{ lang: "0182", count: LISTED.length }]);
  assert.equal(g.itemNames.length, VISIBLE.length);
  assert.deepEqual(g.itemClientTags, ["console"]);
  // REST, paged.
  for (const limit of [1, 2]) {
    const { ids, pages } = await restIds(limit);
    assert.deepEqual(ids, ["v-plain", "v-continuing", "v-readonly"]);
    for (const n of pages.slice(0, -1)) assert.equal(n, limit);
  }
  // By id, on every transport: visible items read; hidden ones are the existing not found.
  for (const id of VISIBLE) {
    assert.equal((await core.getItem({ auth: bob, id }))?.id, id);
    assert.equal(ok(await h.gql(`query($id:String!){ item(id:$id){ id } }`, { id }, BOB)).item?.id, id);
    assert.equal((await rest(`/items/${id}`)).status, 200);
  }
  for (const id of HIDDEN) {
    assert.equal(await core.getItem({ auth: bob, id }), null);
    assert.equal(ok(await h.gql(`query($id:String!){ item(id:$id){ id } }`, { id }, BOB)).item, null);
    assert.equal((await rest(`/items/${id}`)).status, 404);
    await assert.rejects(mcpGet(id), /not found/i);
  }
  assert.match(JSON.stringify(await mcpGet("v-plain")), /v-plain/);
};

test("every reader and consumer hides pending, finalizing and cancelled destinations; sources stay", async () => {
  await seedMix();
  const before = await Promise.all(HIDDEN.map(id => ref("bob", id).get()));
  const posts = taskPosts();
  await assertReaders();
  // Reading never re-posted a hidden destination's task, or wrote it.
  assert.equal(taskPosts(), posts);
  const now = await Promise.all(HIDDEN.map(id => ref("bob", id).get()));
  assert.deepEqual(now.map(s => s.updateTime.toMillis()), before.map(s => s.updateTime.toMillis()));
  assert.deepEqual(now.map(s => s.data().taskId), [null, null, null]);
  // Share is a by-id read too.
  const shared = await core.shareItem({ auth: bob, itemId: "h-cancelled", targetUserId: "carol" });
  assert.equal(shared.success, false);
});

test("visibility follows the stored state with the flag off", async () => {
  delete process.env.RESPONDENT_SESSIONS;
  await seedMix();
  await assertReaders();
});

// --- real continuations ---------------------------------------------------------

const client = () => core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(CONSOLE_SA, a) });
const readTask = (taskId: string) => core.taskHead(taskId, { uid: "alice", token: userToken("alice") });
class Crash extends Error {}
const transfer = (opId: string, S: string, crashAfter?: string) => core.runContinuation({
  client: client(), opId, source: { uid: "alice", itemId: S }, action: { kind: "transfer", recipient: { kind: "user", uid: "bob", installation: "graffiticode" } },
  respondent: { uid: "alice", accessToken: accessToken("alice") }, freePlanUid: TRIAL_UID, readTask,
  hooks: { after: (s: string) => { if (s === crashAfter) throw new Crash(s); } },
});
const seedSource = async (S: string) => {
  const code = await fold(S);
  await ref("alice", S).set({ id: S, name: "civic", lang: "0182", mark: 1, help: "[]", isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1, taskId: h.addTask({ lang: "0182", code }), code, respondentSession: S });
};
const bobSees = async (id: string) => {
  const listed = (await core.getItems({ auth: bob, lang: "0182" })).some((i: any) => i.id === id);
  const counted = (await core.countItems({ auth: bob, langs: ["0182"] }))[0].count;
  const byId = (await core.getItem({ auth: bob, id })) !== null;
  return { listed, counted, byId };
};

test("a destination stays hidden until C5 unlocks it, then reads normally; its source stays visible throughout", async () => {
  await seedSource("item-S");
  for (const step of ["C1", "C3", "C4"]) {
    await assert.rejects(transfer("op-v", "item-S", step), Crash);
    const D = (await api.store.status({ opId: "op-v" })).operation.destination;
    assert.deepEqual(await bobSees(D), { listed: false, counted: 0, byId: false }, step);
    assert.equal((await core.getItem({ auth: { uid: "alice", token: userToken("alice") }, id: "item-S" }))?.id, "item-S", step);
    assert.ok((await core.getItems({ auth: { uid: "alice", token: userToken("alice") }, lang: "0182" })).some((i: any) => i.id === "item-S"), step);
  }
  const posts = taskPosts();
  assert.equal((await transfer("op-v", "item-S")).outcome, "completed");
  const D = (await api.store.status({ opId: "op-v" })).operation.destination;
  assert.equal(taskPosts(), posts, "no read posted the destination while it was hidden");
  assert.deepEqual(await bobSees(D), { listed: true, counted: 1, byId: true });
  // Unlocked, its first read posts its task, as a claimed copy's does.
  assert.ok((await core.getItem({ auth: bob, id: D })).taskId);
  assert.equal((await rest(`/items/${D}`)).status, 200);
});

test("a cancelled destination stays hidden; its source is open and visible again", async () => {
  await seedSource("item-C");
  await assert.rejects(transfer("op-c", "item-C", "C3"), Crash);
  assert.equal((await core.cancelContinuation({ client: client(), opId: "op-c" })).outcome, "cancelled");
  const D = (await api.store.status({ opId: "op-c" })).operation.destination;
  assert.equal((await ref("bob", D).get()).data().continuation.state, "cancelled");
  assert.deepEqual(await bobSees(D), { listed: false, counted: 0, byId: false });
  assert.equal((await rest(`/items/${D}`)).status, 404);
  const x = await core.getItem({ auth: { uid: "alice", token: userToken("alice") }, id: "item-C" });
  assert.equal(x?.id, "item-C");
  assert.equal((await ref("alice", "item-C").get()).data().continuation, undefined);
});

// The users these tests continue responses to: a transfer's recipient must exist at C1.
async function seedRecipients() {
  await Promise.all(["alice", "bob", "carol", "canary-a", "canary-b"].map(uid => h.db.doc(`users/${uid}`).set({ uid }, { merge: true })));
}
