// Restoring an item's earlier version (MCP update_item restore_version), and the
// history get_item lists (core restoreItemVersion / listItemVersions).
//
// A restore is its own write path: it makes no external write (R1); the version it
// replaces, and the one an update replaces, always keep a record, so the
// previous_version a caller is told about can be restored (R2); every restore,
// including one to the current version, commits in one transaction fenced against
// generation (R3); history is ordered before it is limited (R4); and a target with a
// missing or older-shape record is fully defined (R5).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";

let h: Harness;
let items: any;
let versions: any;
let revise: any;
let jobs: any;
let protocol: any;
before(async () => {
  h = await start();
  items = await import("@graffiticode-app/core/items");
  versions = await import("@graffiticode-app/core/versions");
  revise = await import("@graffiticode-app/core/revise");
  jobs = await import("@graffiticode-app/core/generation-jobs");
  protocol = await import("@graffiticode-app/core/generation-protocol");
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  await h.db.doc("system/generation-protocol").set({ minProtocol: 2, activatedAt: Date.now(), activatedBy: "baseline" });
  protocol.resetProtocolFloorCache();
  h.setLlm(() => DEFAULT_PROGRAM);
});

const MCP = { externalWrites: false } as const;
const alice = { uid: "alice", token: userToken("alice") };
const ctx = { token: userToken("alice") };
const trial = (ns: string) => ({ uid: TRIAL_UID, token: "free-plan", freePlan: true, sessionNamespace: ns });
const DEFAULT_PROGRAM = readFileSync(new URL("../../node_modules/@graffiticode/l0175/dist/static/template.gc", import.meta.url), "utf8");
const doc = async (p: string) => (await h.db.doc(p).get()).data();
const itemPath = (uid: string, id: string) => `users/${uid}/items/${id}`;
const vPath = (uid: string, id: string, t: string) => `users/${uid}/versions/${id}__${t}`;
const LIVE = () => ({ freePlan: true, expiresAt: Date.now() + 3_600_000 });

async function seedItem(uid: string, id: string, fields: Record<string, unknown>) {
  await h.db.doc(itemPath(uid, id)).set({
    lang: "0175", name: "Lighthouse", client: "mcp", help: "[]", created: 1_000, updated: 2_000, mark: 1,
    upstreamLangs: [], generationStatus: "ready", ...fields,
  });
}
async function seedVersion(uid: string, id: string, taskId: string, fields: Record<string, unknown> = {}) {
  await h.db.doc(vPath(uid, id, taskId)).set({
    itemId: id, taskId, lang: "0175", upstreamLangs: [], langs: ["0175"], name: "Lighthouse", mark: 1,
    client: "mcp", source: "generation-job", createdAt: 1_000, ...fields,
  });
}
const task = (root: string, lang = "0175") => h.addTask({ lang, code: { root } });
const rejectsWith = (p: Promise<unknown>, re: RegExp | ((e: any) => boolean)) =>
  assert.rejects(p, (e: any) => (typeof re === "function" ? re(e) : re.test(`${e?.reason ?? ""} ${e?.code ?? ""} ${e?.message ?? ""}`)));

test("restore round trip: back to an earlier version and forward again, history unchanged", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t2, code: { root: "2" } });
  await seedVersion("alice", "it", t1, { createdAt: 1_000 });
  await seedVersion("alice", "it", t2, { createdAt: 2_000 });
  const r = await items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, MCP);
  assert.deepEqual(r, { itemId: "it", version: t1, previousVersion: t2, restored: true });
  const it = await doc(itemPath("alice", "it"));
  assert.equal(it.taskId, t1);
  assert.deepEqual(it.code, { root: "1" });
  assert.equal(it.generationStatus, "ready");
  const help = JSON.parse(it.help);
  assert.equal(help.at(-1).taskId, t1);
  assert.equal(help.at(-1).user, items.RESTORE_HELP_TEXT);
  const v1 = await doc(vPath("alice", "it", t1));
  assert.equal(v1.createdAt, 1_000, "a revisit, not a new row");
  assert.equal(typeof v1.lastSeenAt, "number");
  const back = await items.restoreItemVersion({ auth: alice, itemId: "it", version: t2 }, MCP);
  assert.equal(back.previousVersion, t1);
  assert.equal((await doc(itemPath("alice", "it"))).taskId, t2);
});

test("R1: a restore makes no external write, even for an item with a saving connection", async () => {
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
  const t1 = task("1", "0176"), t2 = task("2", "0176");
  const lastWrite = { state: "ok", taskId: t2, at: 2_000 };
  await seedItem("alice", "it", { lang: "0176", taskId: t2, code: { root: "2" }, lastWrite });
  await seedVersion("alice", "it", t1, { lang: "0176", langs: ["0176"] });
  h.calls.length = 0;
  await items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, MCP);
  assert.equal((await doc(itemPath("alice", "it"))).taskId, t1);
  assert.equal((await h.db.collection("effects").get()).size, 0, "no connection-write intent or other effect");
  assert.deepEqual(h.calls.filter(c => c.path === "/command" || c.body?.connectionId), [], "nothing sent through a connection");
  assert.deepEqual((await doc(itemPath("alice", "it"))).lastWrite, lastWrite);
  // Without the trusted no-external-writes argument it refuses, writing nothing.
  for (const trusted of [undefined, {}, { externalWrites: true }]) {
    await rejectsWith(items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, trusted), /externalWrites: false/);
  }
});

test("R2: an update keeps the version it replaces, even one with no record, and it can be restored", async () => {
  const created = await revise.createFromDescription(ctx, { lang: "0175", description: "A lighthouse passage.", client: "mcp" }, MCP);
  await h.drainJobs();
  const before = (await doc(itemPath("alice", created.itemId))).taskId;
  // An item from before version records: its current version has none.
  await h.db.doc(vPath("alice", created.itemId, before)).delete();
  h.setLlm(() => DEFAULT_PROGRAM.replace('"Title"', '"Harder title"'));
  const revised = await revise.reviseItem(ctx, { itemId: created.itemId, modification: "Make the title harder.", client: "mcp" }, MCP);
  await h.drainJobs();
  assert.equal(revised.previousVersion, before);
  const after = (await doc(itemPath("alice", created.itemId))).taskId;
  assert.notEqual(after, before, "a new version");
  const kept = await doc(vPath("alice", created.itemId, before));
  assert.ok(kept, "the replaced version has a record, written with the replacement");
  assert.equal(kept.label, "Before update");
  const r = await items.restoreItemVersion({ auth: alice, itemId: created.itemId, version: before }, MCP);
  assert.equal(r.restored, true);
  assert.equal((await doc(itemPath("alice", created.itemId))).taskId, before);
});

test("R2: a restore keeps the version it replaces too", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t2, code: { root: "2" }, updated: 5_000 });
  await seedVersion("alice", "it", t1);
  const r = await items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, MCP);
  const kept = await doc(vPath("alice", "it", t2));
  assert.equal(kept.label, "Before restore");
  assert.equal(kept.createdAt, 5_000, "dated when that version was made");
  assert.equal((await items.restoreItemVersion({ auth: alice, itemId: "it", version: r.previousVersion }, MCP)).restored, true);
  assert.equal((await doc(itemPath("alice", "it"))).taskId, t2);
});

test("R3: restoring the current version is refused while a generation owns the item", async () => {
  const t1 = task("1");
  await seedItem("alice", "it", { taskId: t1, code: { root: "1" }, generationStatus: "generating" });
  await seedVersion("alice", "it", t1);
  for (const state of ["reserved", "running"]) {
    await h.db.doc(itemPath("alice", "it")).update({ generation: { id: "gen-1", state } });
    await rejectsWith(items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, MCP), /generation_in_progress/);
    assert.equal((await doc(itemPath("alice", "it"))).generationStatus, "generating", "never cleared to ready");
  }
});

test("R3/R5: a failed current version with no record is restored in the transaction, its record synthesized once", async () => {
  const t = task("1");
  await seedItem("alice", "it", {
    taskId: t, code: { root: "1" }, upstreamLangs: ["0185"], generationStatus: "failed", generationError: "It broke.",
    generationFailure: { code: "generation_failed", retryable: true, message: "It broke." },
  });
  const r = await items.restoreItemVersion({ auth: alice, itemId: "it", version: t }, MCP);
  assert.deepEqual(r, { itemId: "it", version: t, previousVersion: t, restored: true });
  const it = await doc(itemPath("alice", "it"));
  assert.equal(it.generationStatus, "ready");
  assert.equal(it.generationError, null);
  assert.equal(it.generationFailure, null);
  assert.equal(it.taskId, t);
  const v = await doc(vPath("alice", "it", t));
  assert.equal(v.label, "Restored current version");
  assert.equal(v.source, "mcp");
  assert.deepEqual(v.langs, ["0175", "0185"]);
  assert.equal("lastSeenAt" in v, false, "one write: created, not created and revisited");
  // Once more: nothing failed now, so nothing to do and nothing written.
  const before = (await h.db.doc(itemPath("alice", "it")).get()).updateTime;
  const again = await items.restoreItemVersion({ auth: alice, itemId: "it", version: t }, MCP);
  assert.equal(again.restored, false);
  assert.ok((await h.db.doc(itemPath("alice", "it")).get()).updateTime.isEqual(before));
});

test("R3: a restore racing a generation reservation never leaves a reserved job behind a ready item", async (t) => {
  h.setLlm(() => DEFAULT_PROGRAM, 150);
  const tally: Record<string, number> = {};
  for (let i = 0; i < 8; i++) {
    for (const sameVersion of [true, false]) {
      await h.resetFirestore();
      await h.db.doc("system/generation-protocol").set({ minProtocol: 2, activatedAt: Date.now(), activatedBy: "baseline" });
      protocol.resetProtocolFloorCache();
      const t1 = task(`a${i}`), t2 = task(`b${i}`);
      await seedItem("alice", "it", {
        taskId: t2, code: { root: `b${i}` },
        ...(sameVersion ? { generationStatus: "failed", generationError: "It broke." } : {}),
      });
      await seedVersion("alice", "it", t1);
      await seedVersion("alice", "it", t2);
      const target = sameVersion ? t2 : t1;
      // Staggered, so the two commit in both orders across iterations.
      const reserve = new Promise(resolve => setTimeout(resolve, i * 6)).then(() => jobs.reserveGeneration({ auth: alice, itemId: "it", lang: "0175", prompt: "p", modification: "m", baseTaskId: t2, externalWrites: false }))
        .then(() => "ok", (e: any) => e?.reason ?? e?.message);
      const restore = items.restoreItemVersion({ auth: alice, itemId: "it", version: target }, MCP)
        .then(() => "ok", (e: any) => e?.reason ?? e?.message);
      // Mid-flight: whenever a job owns the item, it reads generating.
      const mid = await doc(itemPath("alice", "it"));
      if (["reserved", "running"].includes(mid.generation?.state)) assert.notEqual(mid.generationStatus, "ready", `iteration ${i}`);
      const [rs, rr] = await Promise.all([reserve, restore]);
      const key = `${sameVersion ? "same" : "different"} reserve=${rs} restore=${rr}`;
      tally[key] = (tally[key] ?? 0) + 1;
      assert.ok(rr === "ok" || rr === "generation_in_progress", `restore: ${rr}`);
      assert.ok(rs === "ok" || rs === "item_changed", `reserve: ${rs}`);
      if (!sameVersion && rs === "ok" && rr === "ok") {
        // Both can only succeed in sequence: the job completed before the restore committed.
        const job = (await h.db.collection("generation-jobs").get()).docs[0].data();
        assert.equal(job.dispatch.state, "completed");
        assert.equal((await doc(itemPath("alice", "it"))).taskId, t1, "the restore came last");
      }
      await h.drainJobs();
      const end = await doc(itemPath("alice", "it"));
      assert.ok(!["reserved", "running"].includes(end.generation?.state), "no job left owning the item");
      assert.equal(end.generationStatus, "ready");
    }
  }
  t.diagnostic(JSON.stringify(tally));
  // Both orders happened: a refused restore, and a restore that committed first.
  assert.ok(Object.keys(tally).some(k => k.includes("restore=generation_in_progress")), JSON.stringify(tally));
  assert.ok(Object.keys(tally).some(k => k.includes("restore=ok")), JSON.stringify(tally));
  h.setLlm(() => DEFAULT_PROGRAM);
});

test("a task from another item, or with no record, is not a version of this item", async () => {
  const t1 = task("1"), t2 = task("2"), other = task("3");
  await seedItem("alice", "it", { taskId: t2, code: { root: "2" } });
  await seedItem("alice", "other", { taskId: other, code: { root: "3" } });
  await seedVersion("alice", "other", other);
  for (const version of [other, t1, "no-such-task"]) {
    await rejectsWith(items.restoreItemVersion({ auth: alice, itemId: "it", version }, MCP), e => e.reason === "unknown-version" && e.code === "invalid_input");
  }
  assert.equal((await doc(itemPath("alice", "it"))).taskId, t2, "nothing written");
});

test("R5: an older compound record without langs restores its whole chain", async () => {
  const t1 = task("1", "0176"), t2 = task("2", "0176");
  await seedItem("alice", "it", { lang: "0176", taskId: t2, code: { root: "2" } });
  const legacy = { itemId: "it", taskId: t1, lang: "0176", upstreamLangs: ["0185"], name: "Old", client: "console", source: "backfill", createdAt: 500 };
  await h.db.doc(vPath("alice", "it", t1)).set(legacy);
  await items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, MCP);
  const it = await doc(itemPath("alice", "it"));
  assert.equal(it.lang, "0176");
  assert.deepEqual(it.upstreamLangs, ["0185"]);
  const { lastSeenAt, ...stored } = await doc(vPath("alice", "it", t1));
  assert.equal(typeof lastSeenAt, "number");
  assert.deepEqual(stored, legacy, "its stored shape is otherwise unchanged");
});

test("R5: a record deleted between the check and the transaction refuses, writing nothing", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t2, code: { root: "2" } });
  await seedVersion("alice", "it", t1);
  // The restore reads the target's program between its check and its transaction.
  h.setTaskGetGate(async () => { await h.db.doc(vPath("alice", "it", t1)).delete(); });
  try {
    await rejectsWith(items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, MCP), e => e.reason === "unknown-version");
  } finally {
    h.setTaskGetGate(null);
  }
  const it = await doc(itemPath("alice", "it"));
  assert.equal(it.taskId, t2);
  assert.equal(await doc(vPath("alice", "it", t2)), undefined, "no predecessor record either: the transaction wrote nothing");
});

test("an unreadable task response fails the restore typed and retryable, quoting nothing, writing nothing", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem("alice", "it", { taskId: t2, code: { root: "2" } });
  await seedVersion("alice", "it", t1);
  const sentinel = "SENTINEL-core-4d1e-task-body";
  h.setTaskGetGate(async () => ({ status: 200, raw: `<html>${sentinel}</html>` }));
  const lines: string[] = [];
  const warn = console.warn, error = console.error, log = console.log;
  console.warn = console.error = console.log = (...a: unknown[]) => { lines.push(a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")); };
  try {
    await rejectsWith(items.restoreItemVersion({ auth: alice, itemId: "it", version: t1 }, MCP), e =>
      e.code === "unavailable" && e.extensions?.recovery?.action === "retry-same-key"
      && e.message === "That version couldn't be read, so nothing was restored." && !String(e.stack).includes(sentinel));
  } finally {
    console.warn = warn; console.error = error; console.log = log;
    h.setTaskGetGate(null);
  }
  assert.equal(lines.join("\n").includes(sentinel), false, lines.join("\n"));
  assert.equal((await doc(itemPath("alice", "it"))).taskId, t2);
  assert.equal(await doc(vPath("alice", "it", t2)), undefined);
});

test("free plan: a session restores its own item; another session's version is refused; no trial revision is spent", async () => {
  const t1 = task("1"), t2 = task("2"), theirs = task("3");
  await seedItem(TRIAL_UID, "mine", { taskId: t2, code: { root: "2" }, sessionNamespace: "ns-a", trialRevisions: 2, ...LIVE() });
  await seedVersion(TRIAL_UID, "mine", t1, { freePlan: true, sessionNamespace: "ns-a", expiresAt: 1 /* long past: the item decides */ });
  await seedItem(TRIAL_UID, "theirs", { taskId: theirs, code: { root: "3" }, sessionNamespace: "ns-b", ...LIVE() });
  await seedVersion(TRIAL_UID, "theirs", theirs, { freePlan: true, sessionNamespace: "ns-b" });
  await rejectsWith(items.restoreItemVersion({ auth: trial("ns-a"), itemId: "mine", version: theirs }, MCP), e => e.reason === "unknown-version");
  const r = await items.restoreItemVersion({ auth: trial("ns-a"), itemId: "mine", version: t1 }, MCP);
  assert.equal(r.restored, true);
  const it = await doc(itemPath(TRIAL_UID, "mine"));
  assert.equal(it.taskId, t1);
  assert.equal(it.trialRevisions, 2, "a restore is not a revision");
  assert.ok(it.expiresAt > Date.now(), "the item's expiry moves forward as on any update");
});

test("an expired free-plan item can't be restored or listed", async () => {
  const t1 = task("1"), t2 = task("2");
  await seedItem(TRIAL_UID, "old", { taskId: t2, code: { root: "2" }, sessionNamespace: "ns-a", freePlan: true, expiresAt: Date.now() - 1 });
  await seedVersion(TRIAL_UID, "old", t1);
  await rejectsWith(items.restoreItemVersion({ auth: trial("ns-a"), itemId: "old", version: t1 }, MCP), e => e.code === "free_plan_item_expired");
  await rejectsWith(versions.listItemVersions({ auth: trial("ns-a"), itemId: "old" }), e => e.code === "free_plan_item_expired");
});

test("R4: the list is this item's versions only, newest first, ordered before it is limited (over 200)", async () => {
  await seedItem(TRIAL_UID, "big", { taskId: "t-229", sessionNamespace: "ns-a", ...LIVE() });
  await seedItem(TRIAL_UID, "else", { taskId: "x", sessionNamespace: "ns-b", ...LIVE() });
  const order = Array.from({ length: 230 }, (_, i) => i).sort(() => Math.random() - 0.5);
  for (let start = 0; start < order.length; start += 100) {
    const batch = h.db.batch();
    for (const i of order.slice(start, start + 100)) {
      batch.set(h.db.doc(vPath(TRIAL_UID, "big", `t-${i}`)), { itemId: "big", taskId: `t-${i}`, lang: i % 2 ? "0175" : "0179", createdAt: 10_000 + i, source: "generation-job", label: `turn ${i}` });
    }
    await batch.commit();
  }
  // Another session's item's versions, under the same trial uid, newer than all of them.
  for (let i = 0; i < 5; i++) await seedVersion(TRIAL_UID, "else", `y-${i}`, { createdAt: 99_000 + i });
  const list = await versions.listItemVersions({ auth: trial("ns-a"), itemId: "big" });
  assert.deepEqual(list.map((v: any) => v.version), Array.from({ length: 20 }, (_, k) => `t-${229 - k}`));
  assert.equal(list[0].current, true);
  assert.equal(list.filter((v: any) => v.current).length, 1);
  assert.deepEqual(list[0], { version: "t-229", created: "10229", label: "turn 229", source: "generation-job", current: true });
  // Versions in both languages (odd 0175, even 0179) are listed: the list doesn't follow the item's lang.
  const all = await versions.listItemVersions({ auth: trial("ns-a"), itemId: "big", limit: 50 });
  assert.equal(all.length, 50);
  assert.ok(all.every((v: any, k: number) => k === 0 || Number(all[k - 1].created) > Number(v.created)));
});

test("R4: the (itemId, createdAt desc) index the list needs is declared", () => {
  const indexes = JSON.parse(readFileSync(new URL("../../packages/console/firestore.indexes.json", import.meta.url), "utf8")).indexes;
  const found = indexes.find((ix: any) => ix.collectionGroup === "versions" && ix.queryScope === "COLLECTION"
    && JSON.stringify(ix.fields) === JSON.stringify([{ fieldPath: "itemId", order: "ASCENDING" }, { fieldPath: "createdAt", order: "DESCENDING" }]));
  assert.ok(found);
});
