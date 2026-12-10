// Unviewed items (core/src/unviewed.ts): content that reached an item from outside the
// console is flagged until the console acknowledges the revision it displayed. And the
// console's conditional save (updateItem with clientSaveId/baseRevision), which keeps a
// retry from replaying an older draft over a newer revision.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { generate, ok } from "./helpers";

let h: Harness;
let items: any;
let jobs: any;
let protocol: any;
before(async () => {
  h = await start();
  items = await import("@graffiticode-app/core/items");
  jobs = await import("@graffiticode-app/core/generation-jobs");
  protocol = await import("@graffiticode-app/core/generation-protocol");
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  await h.db.doc("system/generation-protocol").set({ minProtocol: 2, activatedAt: Date.now(), activatedBy: "baseline" });
  protocol.resetProtocolFloorCache();
  await h.db.doc("users/alice").set({ uid: "alice" });
  await h.db.doc("users/bob").set({ uid: "bob" });
});

const alice = { uid: "alice", token: userToken("alice") };
const aliceGql = { token: userToken("alice") };
const doc = async (p: string) => (await h.db.doc(p).get()).data();
const itemPath = (uid: string, id: string) => `users/${uid}/items/${id}`;
const vPath = (uid: string, id: string, t: string) => `users/${uid}/versions/${id}__${t}`;
const task = (root: string, lang = "0175") => h.addTask({ lang, code: { root } });
const trial = (ns: string) => ({ uid: TRIAL_UID, token: "free-plan", freePlan: true, sessionNamespace: ns });

async function seedItem(uid: string, id: string, fields: Record<string, unknown> = {}) {
  await h.db.doc(itemPath(uid, id)).set({
    id, lang: "0175", name: "Lighthouse", client: "console", help: "[]", created: 1_000, updated: 2_000, mark: 1,
    upstreamLangs: [], generationStatus: "ready", ...fields,
  });
}

// --- Flagging -------------------------------------------------------------

test("an external generation is flagged when it commits, a console one never", async () => {
  const r = await h.gql(`mutation($lang:String!,$prompt:String!,$modification:String!,$origin:String){
    startCodeGeneration(lang:$lang, prompt:$prompt, modification:$modification, client:"mcp", origin:$origin){ itemId } }`,
  { lang: "0175", prompt: "A lighthouse", modification: "A lighthouse", origin: "external" }, aliceGql);
  await h.drainJobs();
  const flagged = ok(r).startCodeGeneration.itemId;
  const it = await doc(itemPath("alice", flagged));
  assert.equal(it.generationStatus, "ready");
  assert.equal(it.unviewed, true);

  // Tagged "mcp" but sent by the console (New Item under the MCP filter): no origin, no flag.
  const consoleMade = ok(await generate(h, aliceGql, {})).startCodeGeneration.itemId;
  assert.notEqual((await doc(itemPath("alice", consoleMade))).unviewed, true);
});

test("a reservation is never flagged, so a failed external generation leaves no dot", async () => {
  const { itemId } = await jobs.reserveGeneration({
    auth: alice, lang: "0175", prompt: "x", modification: "x", client: "mcp", origin: "external",
  });
  const shell = await doc(itemPath("alice", itemId));
  assert.notEqual(shell.unviewed, true);
  assert.deepEqual(await items.getUnviewedLangs({ auth: alice }), []);
});

test("a retried generation keeps its origin", async () => {
  const { itemId, generationId } = await jobs.reserveGeneration({
    auth: alice, lang: "0175", prompt: "x", modification: "x", client: "mcp", origin: "external",
  });
  assert.equal((await doc(`generation-jobs/${generationId}`)).envelope.origin, "external");
  await h.db.doc(`generation-jobs/${generationId}`).update({ "dispatch.state": "failed", "dispatch.failure": { code: "x", retryable: true, message: "x" } });
  await h.db.doc(itemPath("alice", itemId)).update({ generation: { id: generationId, state: "failed" } });
  const again = await jobs.retryGeneration({ auth: alice, itemId });
  assert.equal((await doc(`generation-jobs/${again.generationId}`)).envelope.origin, "external");
});

test("createItem flags only an external create", async () => {
  const t = task("1");
  const ext = await items.createItem({ auth: alice, lang: "0175", taskId: t, client: "mcp", origin: "external" });
  assert.equal((await doc(itemPath("alice", ext.id))).unviewed, true);
  const mine = await items.createItem({ auth: alice, lang: "0175", taskId: task("2"), client: "mcp" });
  assert.notEqual((await doc(itemPath("alice", mine.id))).unviewed, true);
});

test("an external update is flagged; a console update and a metadata edit are not", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 1 });
  await items.updateItem({ auth: alice, id: "it", taskId: task("2"), client: "mcp" });
  assert.notEqual((await doc(itemPath("alice", "it"))).unviewed, true);
  await items.updateItem({ auth: alice, id: "it", taskId: task("3"), origin: "external" });
  assert.equal((await doc(itemPath("alice", "it"))).unviewed, true);
  await h.db.doc(itemPath("alice", "it")).update({ unviewed: false });
  await items.updateItem({ auth: alice, id: "it", name: "Renamed", origin: "external" });
  assert.equal((await doc(itemPath("alice", "it"))).unviewed, false);
});

test("an external restore is flagged", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t2, code: { root: "2" }, client: "mcp" });
  await h.db.doc(vPath("alice", "it", t1)).set({ itemId: "it", taskId: t1, lang: "0175", langs: ["0175"], createdAt: 1 });
  await items.restoreItemVersion({ auth: alice, itemId: "it", version: t1, origin: "external" }, { externalWrites: false });
  assert.equal((await doc(itemPath("alice", "it"))).unviewed, true);
});

test("a share copy with a program is flagged for the recipient, whatever the source's tag", async () => {
  await seedItem("alice", "src", { taskId: task("1"), code: { root: "1" }, client: "console", lastClientSave: { id: "a", revision: 1 } });
  const r = await items.shareItem({ auth: alice, itemId: "src", targetUserId: "bob" });
  assert.equal(r.success, true);
  const copy = await doc(itemPath("bob", r.newItemId));
  assert.equal(copy.unviewed, true);
  assert.equal(copy.lastClientSave, undefined, "the sender's save receipt doesn't travel");
});

test("a share copy with nothing to render is not flagged", async () => {
  await seedItem("alice", "src", { taskId: null, client: "mcp" });
  const r = await items.shareItem({ auth: alice, itemId: "src", targetUserId: "bob" }).catch(() => null);
  if (!r?.newItemId) return; // refused outright: nothing to flag
  assert.equal((await doc(itemPath("bob", r.newItemId))).unviewed, false);
});

// --- Reads ----------------------------------------------------------------

test("a repost read answers with the revision and flag of the same snapshot", async () => {
  await seedItem("bob", "copy", { taskId: null, code: { root: "1" }, unviewed: true, contentRevision: 0 });
  const it = await items.getItem({ auth: { uid: "bob", token: userToken("bob") }, id: "copy", connectionFields: false });
  assert.ok(it.taskId);
  assert.equal(it.contentRevision, 1);
  assert.equal(it.unviewed, true);
  const listed = (await items.getItems({ auth: { uid: "bob", token: userToken("bob") }, lang: "0175" }))[0];
  assert.equal(listed.taskId, it.taskId);
  assert.equal(listed.contentRevision, 1);
});

test("a repost that loses a race reports the winner's task and revision together", async () => {
  await seedItem("bob", "copy", { taskId: null, code: { root: "1" }, contentRevision: 0 });
  const read = await doc(itemPath("bob", "copy"));
  const winner = task("9");
  await h.db.doc(itemPath("bob", "copy")).update({ taskId: winner, contentRevision: 3, unviewed: true });
  const r = await items.commitRepostedTask(h.db.doc(itemPath("bob", "copy")), read, task("1"));
  assert.deepEqual(r, { written: false, taskId: winner, contentRevision: 3, unviewed: true });
});

// --- Acknowledgement ------------------------------------------------------

test("acknowledging an older revision keeps a newer one unviewed", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 5, unviewed: true, updated: 7_000 });
  assert.deepEqual(await items.acknowledgeItemViewed({ auth: alice, id: "it", revision: 4 }), { unviewed: true, contentRevision: 5 });
  assert.equal((await doc(itemPath("alice", "it"))).unviewed, true);
  assert.deepEqual(await items.acknowledgeItemViewed({ auth: alice, id: "it", revision: 5 }), { unviewed: false, contentRevision: 5 });
  const after = await doc(itemPath("alice", "it"));
  assert.equal(after.unviewed, false);
  assert.equal(after.updated, 7_000, "updated untouched");
  assert.equal(after.contentRevision, 5, "revision untouched");
});

test("an item another session can't see can't be acknowledged", async () => {
  await seedItem(TRIAL_UID, "x", { taskId: task("1"), unviewed: true, freePlan: true, sessionNamespace: "ns-a", expiresAt: Date.now() - 1 });
  await assert.rejects(items.acknowledgeItemViewed({ auth: trial("ns-a"), id: "x", revision: 0 }), /not found/i);
});

test("unviewed languages leave out hidden, expired and other workspaces' items", async () => {
  await seedItem("alice", "a", { lang: "0175", taskId: task("1"), unviewed: true });
  await seedItem("alice", "b", { lang: "0180", taskId: task("1"), unviewed: true, mark: 5 });
  await seedItem("alice", "c", { lang: "0181", taskId: task("1"), unviewed: false });
  assert.deepEqual(await items.getUnviewedLangs({ auth: alice }), ["0175"]);

  const live = Date.now() + 3_600_000;
  await seedItem(TRIAL_UID, "t1", { lang: "0182", taskId: task("1"), unviewed: true, freePlan: true, sessionNamespace: "ns-a", expiresAt: live });
  await seedItem(TRIAL_UID, "t2", { lang: "0183", taskId: task("1"), unviewed: true, freePlan: true, sessionNamespace: "ns-b", expiresAt: live });
  await seedItem(TRIAL_UID, "t3", { lang: "0184", taskId: task("1"), unviewed: true, freePlan: true, sessionNamespace: "ns-a", expiresAt: Date.now() - 1 });
  assert.deepEqual(await items.getUnviewedLangs({ auth: trial("ns-a") }), ["0182"]);
});

// --- Conditional saves ----------------------------------------------------

const conditional = (fields: Record<string, unknown>) => items.updateItem({ auth: alice, id: "it", ...fields });

test("a conditional content save commits its receipt and version with the item", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  const r = await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3, source: "editor", label: "typed" });
  assert.equal(r.savedRevision, 4);
  assert.equal(r.savedTaskId, t2);
  assert.equal(r.headRevision, 4);
  const it = await doc(itemPath("alice", "it"));
  assert.equal(it.contentRevision, 4);
  assert.deepEqual({ ...it.lastClientSave, updated: typeof it.lastClientSave.updated }, { id: "a", revision: 4, taskId: t2, updated: "number" });
  const v = await doc(vPath("alice", "it", t2));
  assert.ok(v, "the version is recorded in the same commit");
  assert.equal(v.source, "editor");
  assert.equal(v.label, "typed");
  assert.equal(v.createdAt, it.updated);
});

test("lost response, then an MCP commit: the retry returns the receipt and the head, writing nothing", async () => {
  const t1 = task("1"), t2 = task("2"), t3 = task("3");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3 });
  await items.updateItem({ auth: alice, id: "it", taskId: t3, client: "mcp", origin: "external" });
  const before = await doc(itemPath("alice", "it"));
  assert.equal(before.contentRevision, 5);
  assert.equal(before.unviewed, true);
  // A retry whose task differs from the current one, and one whose task matches.
  for (const retried of [t2, t3]) {
    const r = await conditional({ taskId: retried, clientSaveId: "a", baseRevision: 3 });
    assert.equal(r.savedRevision, 4);
    assert.equal(r.savedTaskId, t2);
    assert.equal(r.headRevision, 5);
    assert.equal(r.headTaskId, t3);
  }
  assert.deepEqual(await doc(itemPath("alice", "it")), before, "N+2 stays current and unviewed");
});

test("a receipt is returned while a newer generation runs, and the generation is left alone", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3 });
  await h.db.doc(itemPath("alice", "it")).update({ taskId: task("3"), contentRevision: 5, generation: { id: "g", state: "running" }, generationStatus: "generating" });
  const before = await doc(itemPath("alice", "it"));
  const r = await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3 });
  assert.equal(r.savedRevision, 4);
  assert.equal(r.headRevision, 5);
  assert.deepEqual(await doc(itemPath("alice", "it")), before);
});

test("a fresh content save during a generation is refused as generation_in_progress", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 3, generation: { id: "g", state: "running" } });
  await assert.rejects(conditional({ taskId: task("2"), clientSaveId: "b", baseRevision: 3 }), (e: any) => e.reason === "generation_in_progress");
});

test("a help-only save during a generation behaves as it does today", async () => {
  const t1 = task("1");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3, generation: { id: "g", state: "running" } });
  const r = await conditional({ taskId: t1, help: "[\"note\"]", clientSaveId: "h", baseRevision: 3 });
  assert.equal(r.savedRevision, 3);
  const it = await doc(itemPath("alice", "it"));
  assert.equal(it.help, "[\"note\"]");
  assert.equal(it.contentRevision, 3, "no revision bump");
  assert.equal(it.updated, 2_000, "updated unchanged");
  assert.equal(it.lastClientSave.id, "h");
});

test("an upstream-only save persists its upstreams without a revision bump", async () => {
  const t1 = task("1");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  await conditional({ taskId: t1, upstreamLangs: ["0180"], clientSaveId: "u", baseRevision: 3 });
  const it = await doc(itemPath("alice", "it"));
  assert.deepEqual(it.upstreamLangs, ["0180"]);
  assert.equal(it.contentRevision, 3);
});

test("a save built on an older revision is refused and writes nothing", async () => {
  const t3 = task("3");
  await seedItem("alice", "it", { taskId: t3, contentRevision: 5 });
  const before = await doc(itemPath("alice", "it"));
  await assert.rejects(conditional({ taskId: task("4"), clientSaveId: "c", baseRevision: 4 }), (e: any) =>
    e.reason === "stale-revision" && e.extensions.currentRevision === 5 && e.extensions.currentTaskId === t3);
  assert.deepEqual(await doc(itemPath("alice", "it")), before);
});

test("Keep mine clears the replaced revision's flag only in a successful conditional save", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 5, unviewed: true });
  await assert.rejects(conditional({ taskId: task("2"), clientSaveId: "k1", baseRevision: 4, clearUnviewedThrough: 4 }));
  assert.equal((await doc(itemPath("alice", "it"))).unviewed, true, "a failed replacement leaves it unviewed");
  await conditional({ taskId: task("2"), clientSaveId: "k2", baseRevision: 5, clearUnviewedThrough: 5 });
  assert.equal((await doc(itemPath("alice", "it"))).unviewed, false);
});

test("a revisited version is touched in the commit, never duplicated", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 1 });
  await h.db.doc(vPath("alice", "it", t2)).set({ itemId: "it", taskId: t2, lang: "0175", createdAt: 1, source: "editor" });
  await conditional({ taskId: t2, clientSaveId: "r", baseRevision: 1 });
  const v = await doc(vPath("alice", "it", t2));
  assert.equal(v.createdAt, 1);
  assert.equal(typeof v.lastSeenAt, "number");
});

test("a save without clientSaveId behaves as before", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 1 });
  const r = await items.updateItem({ auth: alice, id: "it", taskId: t2 });
  assert.equal(r.savedRevision, undefined);
  const it = await doc(itemPath("alice", "it"));
  assert.equal(it.contentRevision, 2);
  assert.equal(it.lastClientSave, undefined);
});
