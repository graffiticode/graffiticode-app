// Marked and unmarked items (core/src/marks.ts): content that reached an item from
// outside the console unmarks it (mark 6) until the console shows that revision; the
// user can Unmark any item. Marking on view names the revision and the unmark shown.
// Also: the console's conditional save, the legacy bridge for shipped consoles, the
// writer fence and the backfill (core/src/marks-admin.ts).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { generate, ok } from "./helpers";
import * as legacy from "./fixtures/legacy-console-queries";

let h: Harness;
let items: any;
let jobs: any;
let protocol: any;
let admin: any;
let mintClaimToken: any;
before(async () => {
  h = await start();
  items = await import("@graffiticode-app/core/items");
  jobs = await import("@graffiticode-app/core/generation-jobs");
  protocol = await import("@graffiticode-app/core/generation-protocol");
  admin = await import("@graffiticode-app/core/marks-admin");
  ({ mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token"));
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
const MARKS = { "X-GC-Marks": "1" };
const doc = async (p: string) => (await h.db.doc(p).get()).data();
const itemPath = (uid: string, id: string) => `users/${uid}/items/${id}`;
const vPath = (uid: string, id: string, t: string) => `users/${uid}/versions/${id}__${t}`;
const task = (root: string, lang = "0175") => h.addTask({ lang, code: { root } });
const trial = (ns: string) => ({ uid: TRIAL_UID, token: "free-plan", freePlan: true, sessionNamespace: ns });
const fenceOff = () => admin.setMarksFence({ on: false, by: "baseline" });

async function seedItem(uid: string, id: string, fields: Record<string, unknown> = {}) {
  await h.db.doc(itemPath(uid, id)).set({
    id, lang: "0175", name: "Lighthouse", client: "console", help: "[]", created: 1_000, updated: 2_000, mark: 1,
    upstreamLangs: [], generationStatus: "ready", ...fields,
  });
}
const it = () => doc(itemPath("alice", "it"));
const unmarkedBy = (data: any, source: string, seq: number) => {
  assert.equal(data.mark, 6);
  assert.equal(data.unmarkSource, source);
  assert.equal(data.unmarkSeq, seq);
  assert.equal(data.unviewed, true, "dual-written for the shipped console");
};

// --- Unmarking ------------------------------------------------------------

test("an external generation unmarks the item when it commits, a console one never", async () => {
  const r = await h.gql(`mutation($lang:String!,$prompt:String!,$modification:String!,$origin:String){
    startCodeGeneration(lang:$lang, prompt:$prompt, modification:$modification, client:"mcp", origin:$origin){ itemId } }`,
  { lang: "0175", prompt: "A lighthouse", modification: "A lighthouse", origin: "external" }, aliceGql, MARKS);
  await h.drainJobs();
  const ext = await doc(itemPath("alice", ok(r).startCodeGeneration.itemId));
  assert.equal(ext.generationStatus, "ready");
  unmarkedBy(ext, "external", 1);

  // Tagged "mcp" but sent by the console (New Item under the MCP filter): no origin.
  const consoleMade = await doc(itemPath("alice", ok(await generate(h, aliceGql, {})).startCodeGeneration.itemId));
  assert.notEqual(consoleMade.mark, 6);
});

test("a reservation never unmarks, so a failed external generation leaves nothing unmarked", async () => {
  const { itemId } = await jobs.reserveGeneration({ auth: alice, lang: "0175", prompt: "x", modification: "x", client: "mcp", origin: "external" });
  assert.notEqual((await doc(itemPath("alice", itemId))).mark, 6);
  assert.deepEqual(await items.getUnmarkedLangs({ auth: alice }), []);
});

test("a retried generation keeps its origin", async () => {
  const { itemId, generationId } = await jobs.reserveGeneration({ auth: alice, lang: "0175", prompt: "x", modification: "x", client: "mcp", origin: "external" });
  assert.equal((await doc(`generation-jobs/${generationId}`)).envelope.origin, "external");
  await h.db.doc(`generation-jobs/${generationId}`).update({ "dispatch.state": "failed", "dispatch.failure": { code: "x", retryable: true, message: "x" } });
  await h.db.doc(itemPath("alice", itemId)).update({ generation: { id: generationId, state: "failed" } });
  const again = await jobs.retryGeneration({ auth: alice, itemId });
  assert.equal((await doc(`generation-jobs/${again.generationId}`)).envelope.origin, "external");
});

test("createItem: an external create arrives unmarked; a console create keeps its mark; mark 6 is the user's own", async () => {
  const ext = await items.createItem({ auth: alice, lang: "0175", taskId: task("1"), client: "mcp", mark: 3, origin: "external" });
  unmarkedBy(await doc(itemPath("alice", ext.id)), "external", 1);
  const mine = await items.createItem({ auth: alice, lang: "0175", taskId: task("2"), client: "mcp", mark: 3 });
  assert.equal((await doc(itemPath("alice", mine.id))).mark, 3);
  const asked = await items.createItem({ auth: alice, lang: "0175", taskId: null, mark: 6 });
  unmarkedBy(await doc(itemPath("alice", asked.id)), "user", 1);
});

test("an external revision of an amber item unmarks it, with the next unmark; a console revision doesn't", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 1, mark: 2, unmarkSeq: 4 });
  await items.updateItem({ auth: alice, id: "it", taskId: task("2"), client: "mcp" });
  assert.equal((await it()).mark, 2);
  await items.updateItem({ auth: alice, id: "it", taskId: task("3"), origin: "external" });
  unmarkedBy(await it(), "external", 5);
  // A metadata-only external call changes no content, so it doesn't unmark.
  await h.db.doc(itemPath("alice", "it")).update({ mark: 1, unviewed: false });
  await items.updateItem({ auth: alice, id: "it", name: "Renamed", origin: "external" });
  assert.equal((await it()).mark, 1);
});

test("a hidden item stays hidden under an external revision, as its transaction reads it", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 1, mark: 1 });
  // Hidden after the caller last read it: the write's own transaction sees mark 5.
  await h.db.doc(itemPath("alice", "it")).update({ mark: 5 });
  await items.updateItem({ auth: alice, id: "it", taskId: task("2"), origin: "external" });
  const after = await it();
  assert.equal(after.mark, 5);
  assert.notEqual(after.unviewed, true);
});

test("an external restore unmarks", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t2, code: { root: "2" }, client: "mcp" });
  await h.db.doc(vPath("alice", "it", t1)).set({ itemId: "it", taskId: t1, lang: "0175", langs: ["0175"], createdAt: 1 });
  await items.restoreItemVersion({ auth: alice, itemId: "it", version: t1, origin: "external" }, { externalWrites: false });
  unmarkedBy(await it(), "external", 1);
});

test("a share copy with a program arrives unmarked for the recipient, whatever the source's tag and mark", async () => {
  await seedItem("alice", "src", { taskId: task("1"), code: { root: "1" }, mark: 5, unmarkSeq: 9, lastClientSave: { id: "a", revision: 1 } });
  const r = await items.shareItem({ auth: alice, itemId: "src", targetUserId: "bob" });
  const copy = await doc(itemPath("bob", r.newItemId));
  unmarkedBy(copy, "external", 1);
  assert.equal(copy.lastClientSave, undefined, "the sender's save receipt doesn't travel");
});

test("a share copy with nothing to render keeps a real mark, never the source's 6", async () => {
  await seedItem("alice", "src", { taskId: null, client: "mcp", mark: 6, unmarkSeq: 2, unviewed: true });
  const r = await items.shareItem({ auth: alice, itemId: "src", targetUserId: "bob" }).catch(() => null);
  if (!r?.newItemId) return; // refused outright
  const copy = await doc(itemPath("bob", r.newItemId));
  assert.equal(copy.mark, 1);
  assert.equal(copy.unmarkSeq, undefined);
  assert.notEqual(copy.unviewed, true);
});

test("a claim copy with a program arrives unmarked; one without stays marked", async () => {
  const live = { freePlan: true, sessionNamespace: "ws-a", expiresAt: Date.now() + 3_600_000 };
  await seedItem(TRIAL_UID, "with", { taskId: task("1"), code: { root: "1" }, client: "mcp", ...live });
  await seedItem(TRIAL_UID, "without", { taskId: null, client: "mcp", generationStatus: "failed", ...live });
  const out = ok(await h.gql(`mutation($t:String!){ claimFreePlanSession(token:$t){ transferred items { id } } }`,
    { t: await mintClaimToken({ sessionNamespace: "ws-a", sessionUuid: "u-1" }) }, aliceGql, MARKS)).claimFreePlanSession;
  const copies = await Promise.all(out.items.map((i: any) => doc(itemPath("alice", i.id))));
  const withCopy = copies.find((c: any) => c.claimedFrom === "with" || c.code);
  assert.ok(withCopy);
  unmarkedBy(withCopy, "external", 1);
  for (const c of copies.filter((c: any) => c !== withCopy)) assert.notEqual(c.mark, 6);
});

// --- Reads ----------------------------------------------------------------

test("a repost read answers with the mark, revision and unmark of one snapshot", async () => {
  await seedItem("bob", "copy", { taskId: null, code: { root: "1" }, mark: 6, unmarkSeq: 1, contentRevision: 0 });
  const got = await items.getItem({ auth: { uid: "bob", token: userToken("bob") }, id: "copy", connectionFields: false });
  assert.ok(got.taskId);
  assert.deepEqual([got.mark, got.contentRevision, got.unmarkSeq], [6, 1, 1]);
});

test("a repost that loses a race reports the winner's task, revision and mark together", async () => {
  await seedItem("bob", "copy", { taskId: null, code: { root: "1" }, contentRevision: 0 });
  const read = await doc(itemPath("bob", "copy"));
  const winner = task("9");
  await h.db.doc(itemPath("bob", "copy")).update({ taskId: winner, contentRevision: 3, mark: 6, unmarkSeq: 2, unviewed: true });
  const r = await items.commitRepostedTask(h.db.doc(itemPath("bob", "copy")), read, task("1"));
  assert.deepEqual(r, { written: false, taskId: winner, contentRevision: 3, unviewed: true, mark: 6, unmarkSeq: 2 });
});

test("unmarked languages leave out expired and other workspaces' items", async () => {
  await seedItem("alice", "a", { lang: "0175", taskId: task("1"), mark: 6 });
  await seedItem("alice", "b", { lang: "0180", taskId: task("1"), mark: 5 });
  await seedItem("alice", "c", { lang: "0181", taskId: task("1"), mark: 1 });
  assert.deepEqual(await items.getUnmarkedLangs({ auth: alice }), ["0175"]);
  const live = Date.now() + 3_600_000;
  await seedItem(TRIAL_UID, "t1", { lang: "0182", taskId: task("1"), mark: 6, freePlan: true, sessionNamespace: "ns-a", expiresAt: live });
  await seedItem(TRIAL_UID, "t2", { lang: "0183", taskId: task("1"), mark: 6, freePlan: true, sessionNamespace: "ns-b", expiresAt: live });
  await seedItem(TRIAL_UID, "t3", { lang: "0184", taskId: task("1"), mark: 6, freePlan: true, sessionNamespace: "ns-a", expiresAt: Date.now() - 1 });
  assert.deepEqual(await items.getUnmarkedLangs({ auth: trial("ns-a") }), ["0182"]);
});

// --- Marking on view, Unmark ----------------------------------------------

test("marking on view names the revision: N doesn't mark N+1", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 5, mark: 6, unmarkSeq: 1, updated: 7_000 });
  assert.deepEqual(await items.markItemViewed({ auth: alice, id: "it", revision: 4, unmarkSeq: 1 }), { mark: 6, contentRevision: 5, unmarkSeq: 1 });
  assert.deepEqual(await items.markItemViewed({ auth: alice, id: "it", revision: 5, unmarkSeq: 1 }), { mark: 1, contentRevision: 5, unmarkSeq: 1 });
  const after = await it();
  assert.equal(after.unviewed, false);
  assert.equal(after.updated, 7_000, "updated untouched");
  assert.equal(after.contentRevision, 5, "revision untouched");
});

test("a delayed view across an Unmark in another tab marks nothing; the new unmark can be marked", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 2, mark: 6, unmarkSeq: 1 });
  // Tab A marks with seq 1.
  await items.markItemViewed({ auth: alice, id: "it", revision: 2, unmarkSeq: 1 });
  // Tab B unmarks: seq 2.
  await items.updateItem({ auth: alice, id: "it", mark: 6 });
  unmarkedBy(await it(), "user", 2);
  // Tab A's delayed request for seq 1 arrives.
  assert.equal((await items.markItemViewed({ auth: alice, id: "it", revision: 2, unmarkSeq: 1 })).mark, 6);
  assert.equal((await it()).mark, 6);
  assert.equal((await items.markItemViewed({ auth: alice, id: "it", revision: 2, unmarkSeq: 2 })).mark, 1);
});

test("Unmark works from green and from hidden, without a revision bump; a colour clears the legacy flag", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 3, mark: 1 });
  await items.updateItem({ auth: alice, id: "it", mark: 6 });
  unmarkedBy(await it(), "user", 1);
  assert.equal((await it()).contentRevision, 3);
  await items.updateItem({ auth: alice, id: "it", mark: 5 });
  assert.equal((await it()).mark, 5);
  assert.equal((await it()).unviewed, false);
  await items.updateItem({ auth: alice, id: "it", mark: 6 });
  unmarkedBy(await it(), "user", 2);
  await assert.rejects(items.updateItem({ auth: alice, id: "it", mark: 9 }), /Unknown mark/);
});

test("an item another session can't see can't be marked", async () => {
  await seedItem(TRIAL_UID, "x", { taskId: task("1"), mark: 6, freePlan: true, sessionNamespace: "ns-a", expiresAt: Date.now() - 1 });
  await assert.rejects(items.markItemViewed({ auth: trial("ns-a"), id: "x", revision: 0, unmarkSeq: 0 }), /not found/i);
});

// --- Autosaves carry content only -------------------------------------------

const conditional = (fields: Record<string, unknown>) => items.updateItem({ auth: alice, id: "it", ...fields });

test("an autosave carrying a stale mark, name or visibility leaves them alone (both shipped shapes)", async () => {
  const t1 = task("1"), t2 = task("2"), t3 = task("3");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 1, mark: 6, unmarkSeq: 1, name: "Renamed", isPublic: false });
  // rmxi: a conditional save that still carries the item's old metadata.
  const rmxi = await h.gql(legacy.rmxiUpdateItem, {
    id: "it", name: "Old name", taskId: t2, mark: 1, help: "[]", isPublic: true, upstreamLangs: [], clientSaveId: "s1", baseRevision: 1,
  }, aliceGql);
  ok(rmxi);
  let after = await it();
  assert.equal(after.taskId, t2);
  assert.deepEqual([after.mark, after.name, after.isPublic], [6, "Renamed", false]);
  // The bundle before rmxi: help together with mark, no clientSaveId.
  ok(await h.gql(legacy.oldUpdateItem, { id: "it", name: "Old name", taskId: t3, mark: 1, help: "[]", isPublic: true, upstreamLangs: [] }, aliceGql));
  after = await it();
  assert.equal(after.taskId, t3);
  assert.deepEqual([after.mark, after.name, after.isPublic], [6, "Renamed", false]);
});

test("explicit metadata actions and MCP's update still apply their fields", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 1 });
  ok(await h.gql(legacy.oldUpdateItem, { id: "it", mark: 3 }, aliceGql));
  assert.equal((await it()).mark, 3);
  ok(await h.gql(`mutation($id:String!,$name:String,$taskId:String,$help:String){ updateItem(id:$id,name:$name,taskId:$taskId,help:$help){ id } }`,
    { id: "it", name: "From MCP", taskId: task("2"), help: "[\"h\"]" }, aliceGql, MARKS));
  const after = await it();
  assert.equal(after.name, "From MCP");
  assert.equal(after.help, "[\"h\"]");
});

test("a help-only draft sent after the item was marked green leaves it green", async () => {
  const t1 = task("1");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 2, mark: 6, unmarkSeq: 1 });
  await items.markItemViewed({ auth: alice, id: "it", revision: 2, unmarkSeq: 1 });
  await conditional({ taskId: t1, help: "[\"n\"]", clientSaveId: "h1", baseRevision: 2 });
  assert.equal((await it()).mark, 1);
});

// --- Conditional saves ----------------------------------------------------

test("a conditional content save commits its receipt and version with the item", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  const r = await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3, source: "editor", label: "typed" });
  assert.equal(r.savedRevision, 4);
  assert.equal(r.savedTaskId, t2);
  assert.equal(r.headRevision, 4);
  const data = await it();
  assert.equal(data.contentRevision, 4);
  assert.deepEqual({ ...data.lastClientSave, updated: typeof data.lastClientSave.updated }, { id: "a", revision: 4, taskId: t2, updated: "number" });
  const v = await doc(vPath("alice", "it", t2));
  assert.ok(v, "the version is recorded in the same commit");
  assert.equal(v.source, "editor");
  assert.equal(v.label, "typed");
  assert.equal(v.createdAt, data.updated);
});

test("lost response, then an MCP commit: the retry returns the receipt and the head, writing nothing", async () => {
  const t1 = task("1"), t2 = task("2"), t3 = task("3");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3 });
  await items.updateItem({ auth: alice, id: "it", taskId: t3, client: "mcp", origin: "external" });
  const before = await it();
  assert.equal(before.contentRevision, 5);
  assert.equal(before.mark, 6);
  for (const retried of [t2, t3]) {
    const r = await conditional({ taskId: retried, clientSaveId: "a", baseRevision: 3 });
    assert.equal(r.savedRevision, 4);
    assert.equal(r.savedTaskId, t2);
    assert.equal(r.headRevision, 5);
    assert.equal(r.headTaskId, t3);
  }
  assert.deepEqual(await it(), before, "N+2 stays current and unmarked");
});

test("a receipt is returned while a newer generation runs, and the generation is left alone", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3 });
  await h.db.doc(itemPath("alice", "it")).update({ taskId: task("3"), contentRevision: 5, generation: { id: "g", state: "running" }, generationStatus: "generating" });
  const before = await it();
  const r = await conditional({ taskId: t2, clientSaveId: "a", baseRevision: 3 });
  assert.equal(r.savedRevision, 4);
  assert.equal(r.headRevision, 5);
  assert.deepEqual(await it(), before);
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
  const data = await it();
  assert.equal(data.help, "[\"note\"]");
  assert.equal(data.contentRevision, 3, "no revision bump");
  assert.equal(data.updated, 2_000, "updated unchanged");
  assert.equal(data.lastClientSave.id, "h");
});

test("an upstream-only save persists its upstreams without a revision bump", async () => {
  const t1 = task("1");
  await seedItem("alice", "it", { taskId: t1, contentRevision: 3 });
  await conditional({ taskId: t1, upstreamLangs: ["0180"], clientSaveId: "u", baseRevision: 3 });
  const data = await it();
  assert.deepEqual(data.upstreamLangs, ["0180"]);
  assert.equal(data.contentRevision, 3);
});

test("a save built on an older revision is refused and writes nothing", async () => {
  const t3 = task("3");
  await seedItem("alice", "it", { taskId: t3, contentRevision: 5 });
  const before = await it();
  await assert.rejects(conditional({ taskId: task("4"), clientSaveId: "c", baseRevision: 4 }), (e: any) =>
    e.reason === "stale-revision" && e.extensions.currentRevision === 5 && e.extensions.currentTaskId === t3);
  assert.deepEqual(await it(), before);
});

test("Keep mine marks the replaced revision green only with its unmark, in a successful save", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 5, mark: 6, unmarkSeq: 2 });
  await assert.rejects(conditional({ taskId: task("2"), clientSaveId: "k1", baseRevision: 4, markThrough: { revision: 4, unmarkSeq: 2 } }));
  assert.equal((await it()).mark, 6, "a failed replacement leaves it unmarked");
  await conditional({ taskId: task("2"), clientSaveId: "k2", baseRevision: 5, markThrough: { revision: 5, unmarkSeq: 1 } });
  assert.equal((await it()).mark, 6, "a stale unmark marks nothing");
  await conditional({ taskId: task("3"), clientSaveId: "k3", baseRevision: 6, markThrough: { revision: 6, unmarkSeq: 2 } });
  assert.equal((await it()).mark, 1);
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
  const data = await it();
  assert.equal(data.contentRevision, 2);
  assert.equal(data.lastClientSave, undefined);
});

// --- The legacy bridge (shipped consoles, no X-GC-Marks) ---------------------

test("legacy reads: unmarked items are green and unviewed in the green list, before and after the backfill", async () => {
  await seedItem("alice", "flagged", { taskId: task("1"), unviewed: true });            // not yet migrated
  await seedItem("alice", "unmarked", { taskId: task("2"), mark: 6, unmarkSeq: 1, unmarkSource: "external", unviewed: true });
  await seedItem("alice", "plain", { taskId: task("3") });
  for (const q of [legacy.rmxiLoadItems, legacy.oldLoadItems]) {
    const list = ok(await h.gql(q, { lang: "0175", mark: 1, client: "all" }, aliceGql)).items;
    const byId = Object.fromEntries(list.map((i: any) => [i.id, i]));
    assert.deepEqual(Object.keys(byId).sort(), ["flagged", "plain", "unmarked"]);
    assert.equal(byId.unmarked.mark, 1);
    if (q === legacy.rmxiLoadItems) {
      assert.equal(byId.unmarked.unviewed, true);
      assert.equal(byId.flagged.unviewed, true);
      assert.equal(byId.plain.unviewed, false);
    }
  }
  assert.deepEqual(ok(await h.gql(legacy.rmxiUnviewedLangs, {}, aliceGql)).unviewedLangs, ["0175"]);
  await admin.backfillUnmarked({ apply: true });
  const list = ok(await h.gql(legacy.rmxiLoadItems, { lang: "0175", mark: 1, client: "all" }, aliceGql)).items;
  assert.ok(list.every((i: any) => i.mark === 1));
  assert.equal(list.filter((i: any) => i.unviewed).length, 2);
  assert.deepEqual(ok(await h.gql(legacy.rmxiUnviewedLangs, {}, aliceGql)).unviewedLangs, ["0175"]);
});

test("clients with the marker see mark 6 as it is", async () => {
  await seedItem("alice", "unmarked", { taskId: task("2"), mark: 6, unmarkSeq: 1 });
  const green = ok(await h.gql(`query { items(lang:"0175", mark:1, client:"all"){ id mark } }`, {}, aliceGql, MARKS)).items;
  assert.deepEqual(green, []);
  const six = ok(await h.gql(`query { items(lang:"0175", mark:6, client:"all"){ id mark unmarkSeq } }`, {}, aliceGql, MARKS)).items;
  assert.deepEqual(six, [{ id: "unmarked", mark: 6, unmarkSeq: 1 }]);
});

test("legacy acknowledgement: migrated, external, manual and delayed cases", async () => {
  const ack = async (id: string, revision: number) => ok(await h.gql(legacy.rmxiAcknowledge, { id, revision }, aliceGql)).acknowledgeItemViewed;
  // Not yet migrated: the old flag clear, with its revision check.
  await seedItem("alice", "old", { taskId: task("1"), contentRevision: 3, unviewed: true });
  assert.deepEqual(await ack("old", 2), { unviewed: true, contentRevision: 3 });
  assert.deepEqual(await ack("old", 3), { unviewed: false, contentRevision: 3 });
  assert.equal((await doc(itemPath("alice", "old"))).mark, 1);
  // External unmark: marked green.
  await seedItem("alice", "ext", { taskId: task("1"), contentRevision: 3, mark: 6, unmarkSeq: 1, unmarkSource: "external", unviewed: true });
  assert.deepEqual(await ack("ext", 3), { unviewed: false, contentRevision: 3 });
  assert.equal((await doc(itemPath("alice", "ext"))).mark, 1);
  // Manual Unmark at the same revision: refused, stays unmarked (needs a reload).
  await seedItem("alice", "man", { taskId: task("1"), contentRevision: 3, mark: 6, unmarkSeq: 2, unmarkSource: "user", unviewed: true });
  assert.deepEqual(await ack("man", 3), { unviewed: true, contentRevision: 3 });
  assert.equal((await doc(itemPath("alice", "man"))).mark, 6);
  // A delayed request for N after an external N+1: refused.
  await seedItem("alice", "late", { taskId: task("1"), contentRevision: 4, mark: 6, unmarkSeq: 3, unmarkSource: "external", unviewed: true });
  assert.deepEqual(await ack("late", 3), { unviewed: true, contentRevision: 4 });
});

test("legacy Keep mine is refused as reload-required after a manual Unmark", async () => {
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 2, mark: 6, unmarkSeq: 1, unmarkSource: "user", unviewed: true });
  const r = await h.gql(legacy.rmxiUpdateItem, { id: "it", taskId: task("2"), help: "[]", upstreamLangs: [], clientSaveId: "k", baseRevision: 2, clearUnviewedThrough: 2 }, aliceGql);
  assert.equal(r.body.errors?.[0]?.extensions?.conflictReason, "reload-required");
  assert.equal((await it()).mark, 6);
});

// --- The writer fence -----------------------------------------------------

test("with the fence off, no path writes mark 6", async () => {
  await fenceOff();
  // External update and restore.
  await seedItem("alice", "it", { taskId: task("1"), contentRevision: 1, mark: 2 });
  await items.updateItem({ auth: alice, id: "it", taskId: task("2"), origin: "external" });
  assert.deepEqual([(await it()).mark, (await it()).unviewed], [2, true]);
  const t1 = task("1");
  await h.db.doc(vPath("alice", "it", t1)).set({ itemId: "it", taskId: t1, lang: "0175", langs: ["0175"], createdAt: 1 });
  await items.restoreItemVersion({ auth: alice, itemId: "it", version: t1, origin: "external" }, { externalWrites: false });
  assert.equal((await it()).mark, 2);
  // A generation commit.
  const r = await h.gql(`mutation($lang:String!,$prompt:String!,$modification:String!,$origin:String){
    startCodeGeneration(lang:$lang, prompt:$prompt, modification:$modification, client:"mcp", origin:$origin){ itemId } }`,
  { lang: "0175", prompt: "A lighthouse", modification: "A lighthouse", origin: "external" }, aliceGql, MARKS);
  await h.drainJobs();
  const gen = await doc(itemPath("alice", ok(r).startCodeGeneration.itemId));
  assert.notEqual(gen.mark, 6);
  assert.equal(gen.unviewed, true);
  // External createItem.
  const created = await items.createItem({ auth: alice, lang: "0175", taskId: task("3"), client: "mcp", origin: "external" });
  assert.deepEqual([(await doc(itemPath("alice", created.id))).mark, (await doc(itemPath("alice", created.id))).unviewed], [1, true]);
  // Asking for mark 6, on create or update.
  await assert.rejects(items.createItem({ auth: alice, lang: "0175", taskId: null, mark: 6 }), (e: any) => e.reason === "unmark-disabled");
  await assert.rejects(items.updateItem({ auth: alice, id: "it", mark: 6 }), (e: any) => e.reason === "unmark-disabled");
  // Share and claim copies.
  await seedItem("alice", "src", { taskId: task("4"), code: { root: "4" } });
  const shared = await items.shareItem({ auth: alice, itemId: "src", targetUserId: "bob" });
  assert.deepEqual([(await doc(itemPath("bob", shared.newItemId))).mark, (await doc(itemPath("bob", shared.newItemId))).unviewed], [1, true]);
  const live = { freePlan: true, sessionNamespace: "ws-f", expiresAt: Date.now() + 3_600_000 };
  await seedItem(TRIAL_UID, "trial", { taskId: task("5"), code: { root: "5" }, client: "mcp", ...live });
  const out = ok(await h.gql(`mutation($t:String!){ claimFreePlanSession(token:$t){ items { id } } }`,
    { t: await mintClaimToken({ sessionNamespace: "ws-f", sessionUuid: "u-2" }) }, aliceGql, MARKS)).claimFreePlanSession;
  for (const i of out.items) assert.notEqual((await doc(itemPath("alice", i.id))).mark, 6);
  // The backfill writes nothing.
  await seedItem("alice", "flagged", { taskId: task("6"), unviewed: true });
  const pass = await admin.backfillUnmarked({ apply: true });
  assert.equal(pass.changed, 0);
  assert.ok(pass.fenceOff >= 1);
  assert.equal((await doc(itemPath("alice", "flagged"))).mark, 1);
});

// --- Backfill, revert, drop -------------------------------------------------

test("the backfill unmarks flagged items once, skipping hidden ones and what a view already marked", async () => {
  await seedItem("alice", "a", { taskId: task("1"), unviewed: true, mark: 2 });
  await seedItem("alice", "hidden", { taskId: task("1"), unviewed: true, mark: 5 });
  await seedItem("alice", "seen", { taskId: task("1"), unviewed: false });
  const dry = await admin.backfillUnmarked({ apply: false });
  assert.equal(dry.changed, 1);
  assert.equal((await doc(itemPath("alice", "a"))).mark, 2, "a dry run writes nothing");
  const first = await admin.backfillUnmarked({ apply: true });
  assert.equal(first.changed, 1);
  unmarkedBy(await doc(itemPath("alice", "a")), "external", 1);
  assert.equal((await doc(itemPath("alice", "hidden"))).mark, 5);
  assert.equal((await admin.backfillUnmarked({ apply: true })).changed, 0, "the reconciliation pass changes nothing");
});

test("rollback: fence off, revert, count 0; then the field drop keeps only agreeing flags", async () => {
  await seedItem("alice", "a", { taskId: task("1"), mark: 6, unmarkSeq: 1, unmarkSource: "external", unviewed: true });
  await seedItem("bob", "b", { taskId: task("1"), mark: 6, unmarkSeq: 2, unmarkSource: "user", unviewed: true });
  await fenceOff();
  await admin.revertUnmarked({ apply: true });
  assert.equal(await admin.countUnmarked(), 0);
  const a = await doc(itemPath("alice", "a"));
  assert.deepEqual([a.mark, a.unviewed, a.unmarkSeq], [1, true, 1]);

  await admin.setMarksFence({ on: true, by: "baseline" });
  await seedItem("alice", "c", { taskId: task("1"), mark: 6, unviewed: true });
  await seedItem("alice", "d", { taskId: task("1"), mark: 1, unviewed: false });
  await admin.dropUnviewedField({ apply: true });
  assert.equal("unviewed" in (await doc(itemPath("alice", "c"))), false);
  assert.equal("unviewed" in (await doc(itemPath("alice", "d"))), false);
  assert.equal((await doc(itemPath("alice", "a"))).unviewed, true, "disagrees with its mark: kept");
});
