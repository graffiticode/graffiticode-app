// L0189 R1 slice 3: the acceptance log and frame records (core software-frames.ts;
// graffiticode docs/l0189-r1-slice3-design.md). Record-level checks 5, 11, 12 and 13
// of the brief, and the rules the design note adds: repair before bind, the pin
// fence on acknowledgments, pending-acceptance precedence, and saves that wait on
// verification without failing.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";

let h: Harness;
let core: any;
let sf: any;
let mintClaimToken: any;
before(async () => {
  h = await start();
  core = await import("@graffiticode-app/core/items");
  sf = await import("@graffiticode-app/core/software-frames");
  ({ mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token"));
});
after(async () => { await h?.stop(); });

const alice = { uid: "alice", token: userToken("alice") };
const bob = { uid: "bob", token: userToken("bob") };
const FRAME = "frame-0001-aaaa";
const itemPath = (uid: string, id: string) => `users/${uid}/items/${id}`;
const doc = async (p: string) => (await h.db.doc(p).get()).data();

// Per-test fake compiler state: task ids that are rejected or unanswered, and
// each task's no-input model.
let rejected: Set<string>;
let down: Set<string>;
let models: Map<string, any>;
let compiles: any[];
beforeEach(async () => {
  await h.resetFirestore();
  sf.limits.compileTimeoutMs = 20_000;
  rejected = new Set(); down = new Set(); models = new Map(); compiles = [];
  h.setData(({ id }) => {
    if (down.has(id)) return { status: 503, body: { status: "error", error: { message: "unavailable" } } };
    if (rejected.has(id)) return { status: 200, body: envelope(null, [{ message: "undefined function", from: [3, 1] }]) };
    return { status: 200, body: envelope(models.get(id) ?? { type: "software-view", nodes: [], edges: [] }) };
  });
  h.setCompile((req) => {
    compiles.push(req);
    return { status: 200, body: { ...envelope({ type: "software-view", view: { id: (req.data as any)?.view }, input: req.data }), id: "data-task" } };
  });
});

// The api's GET /data and POST /compile answer: { status, data: { data: <model>, errors } }.
const envelope = (data: unknown, errors: unknown[] = []) => ({ status: "success", data: { data, errors } });
const task = (root: string) => h.addTask({ lang: "0189", code: { root } });
async function seed(id: string, taskId: string, extra: Record<string, unknown> = {}) {
  await h.db.doc(itemPath("alice", id)).set({
    lang: "0189", name: "Backend", client: "console", help: "[]", created: 1, updated: 2, mark: 1,
    upstreamLangs: [], generationStatus: "ready", taskId, contentRevision: 1, ...extra,
  });
}
const save = (id: string, taskId: string) => core.updateItem({ auth: alice, id, taskId });
const acceptance = async (id: string) => sf.acceptanceOf(await doc(itemPath("alice", id)));
const ids = async (id: string) => (await acceptance(id)).recent.map((e: any) => e.taskId);

test("check 5: a rejected revision is saved but never accepted, displayed, or accepted on restore", async () => {
  const A = task("A"), B = task("B");
  await seed("it", A);
  await sf.acceptCurrent(alice, "it");
  rejected.add(B);
  await save("it", B);
  assert.equal((await doc(itemPath("alice", "it"))).taskId, B, "the content is saved");
  assert.deepEqual(await ids("it"), [A]);
  const f = await sf.softwareFrame(alice, "it", FRAME);
  assert.equal(f.taskId, A, "the newest accepted revision is displayed");
  assert.equal(f.state, "pending-acceptance");
  await save("it", A);
  await core.restoreItemVersion({ auth: alice, itemId: "it", version: B }, { externalWrites: false });
  assert.deepEqual(await ids("it"), [A], "restoring the rejected revision adds nothing");
});

test("check 12: A, B, C, A, B gives the default baseline A", async () => {
  const A = task("A"), B = task("B"), C = task("C");
  await seed("it", A);
  await sf.softwareFrame(alice, "it", FRAME); // repairs A, binds at seq 1
  for (const t of [B, C, A, B]) await save("it", t);
  const a = await acceptance("it");
  assert.deepEqual(a.recent.map((e: any) => e.taskId), [A, B, C, A, B]);
  assert.equal(a.seq, 5);
  models.set(A, { type: "software-view", snapshot: { revision: "a" }, nodes: [{ id: "n" }], edges: [{ id: "e" }], view: { edges: [] } });
  const f = await sf.softwareFrame(alice, "it", FRAME);
  assert.equal(f.taskId, B);
  assert.equal(compiles.at(-1).data.baseline.taskId, A);
  // The baseline's source graph, not its filtered view.
  assert.deepEqual(compiles.at(-1).data.baseline.nodes, [{ id: "n" }]);
  assert.deepEqual(compiles.at(-1).data.baseline.edges, [{ id: "e" }]);
});

test("check 13: B, C, B changes the display version each time", async () => {
  const B = task("B"), C = task("C");
  await seed("it", B);
  const v0 = (await sf.softwareFrame(alice, "it", FRAME)).displayVersion;
  await save("it", C);
  const v1 = (await sf.softwareFrame(alice, "it", FRAME)).displayVersion;
  await save("it", B);
  const v2 = (await sf.softwareFrame(alice, "it", FRAME));
  assert.ok(v0 < v1 && v1 < v2.displayVersion);
  assert.equal(v2.taskId, B);
});

test("check 11: a view switched back is pending until acknowledged; pending acceptance wins over a matching ack", async () => {
  const A = task("A"), B = task("B");
  await seed("it", A);
  let f = await sf.softwareFrame(alice, "it", FRAME);
  await sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: f.viewId, taskId: f.taskId, displayVersion: f.displayVersion });
  assert.equal((await sf.softwareFrame(alice, "it", FRAME)).state, "current");
  await sf.setSoftwareFrame(alice, "it", FRAME, { viewId: "v2" });
  f = await sf.softwareFrame(alice, "it", FRAME);
  await sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: "v2", taskId: f.taskId, displayVersion: f.displayVersion });
  await sf.setSoftwareFrame(alice, "it", FRAME, { viewId: "default" });
  f = await sf.softwareFrame(alice, "it", FRAME);
  assert.equal(f.state, "pending");
  await sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: "default", taskId: f.taskId, displayVersion: f.displayVersion });
  assert.equal((await sf.softwareFrame(alice, "it", FRAME)).state, "current");
  // A rejected save leaves the view, displayed task and display version as they were.
  rejected.add(B);
  await save("it", B);
  f = await sf.softwareFrame(alice, "it", FRAME);
  assert.equal(f.taskId, A);
  assert.equal(f.state, "pending-acceptance");
});

test("a new frame binds after the repair, so it starts with no change list", async () => {
  const A = task("A"), B = task("B");
  await seed("it", A);
  await sf.acceptCurrent(alice, "it");
  down.add(B);
  await save("it", B); // saved, unverified
  assert.deepEqual(await ids("it"), [A]);
  down.delete(B);
  const f = await sf.softwareFrame(alice, "it", FRAME);
  assert.equal(f.taskId, B);
  assert.deepEqual(await ids("it"), [A, B]);
  assert.equal(compiles.at(-1).data.baseline, undefined, "no baseline for a new frame");
  assert.equal((await doc(`users/alice/frames/it__${FRAME}`)).bindSeq, 2);
});

test("ordering: a verification that lands after a newer save adds nothing", async () => {
  const A = task("A"), B = task("B"), C = task("C");
  await seed("it", A);
  await sf.acceptCurrent(alice, "it");
  down.add(B); await save("it", B);
  await save("it", C);
  down.delete(B);
  assert.equal(await sf.acceptCurrent(alice, "it", B), null, "B is no longer current");
  assert.deepEqual(await ids("it"), [A, C]);
  assert.equal(sf.appendAcceptance({ lang: "0189", acceptance: { seq: 1, recent: [{ seq: 1, taskId: A, contentRevision: 5, at: 0 }] } }, B, 4, 0), null);
});

test("repair: two racing fetches accept the current revision once", async () => {
  const A = task("A");
  await seed("it", A);
  await Promise.all([sf.softwareFrame(alice, "it", FRAME), sf.softwareFrame(alice, "it", "frame-0002-bbbb")]);
  assert.deepEqual(await ids("it"), [A]);
  assert.equal((await acceptance("it")).seq, 1);
});

test("named baselines: refused outside the log; aged out is baseline-unavailable", async () => {
  const A = task("A"), B = task("B");
  await seed("it", A);
  await sf.softwareFrame(alice, "it", FRAME);
  await assert.rejects(sf.setSoftwareFrame(alice, "it", FRAME, { baseline: "never-accepted" }), (e: any) => e.reason === "baseline-unavailable");
  await save("it", B);
  await sf.setSoftwareFrame(alice, "it", FRAME, { baseline: A });
  await h.db.doc(itemPath("alice", "it")).update({ "acceptance.recent": (await acceptance("it")).recent.slice(-1) });
  const f = await sf.softwareFrame(alice, "it", FRAME);
  assert.equal(f.error, "baseline-unavailable");
  assert.equal(f.data, null);
});

test("pins: an ack's pins bump settings once; a stale ack after a reflow applies none", async () => {
  const A = task("A");
  await seed("it", A);
  let f = await sf.softwareFrame(alice, "it", FRAME);
  await assert.rejects(sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: f.viewId, taskId: f.taskId, displayVersion: f.displayVersion, pins: { data: [40, Infinity] } }), (e: any) => e.reason === "invalid-pins");
  await assert.rejects(sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: f.viewId, taskId: f.taskId, displayVersion: f.displayVersion, pins: { data: ["40", 400] } }), (e: any) => e.reason === "invalid-pins");
  const r1 = await sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: f.viewId, taskId: f.taskId, displayVersion: f.displayVersion, pins: { data: [40, 400] } });
  assert.equal(r1.pinsApplied, true);
  f = await sf.softwareFrame(alice, "it", FRAME);
  assert.deepEqual(compiles.at(-1).data.pins, { data: [40, 400] });
  const r2 = await sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: f.viewId, taskId: f.taskId, displayVersion: f.displayVersion, pins: { data: [40, 400] } });
  assert.equal(r2.pinsApplied, false, "the redraw's own pins change nothing");
  assert.equal(r2.state, "current");
  const stale = f.displayVersion;
  await sf.setSoftwareFrame(alice, "it", FRAME, { reflow: true });
  const settingsAfterReflow = (await doc(`users/alice/frames/it__${FRAME}`)).settings;
  const r3 = await sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: f.viewId, taskId: f.taskId, displayVersion: stale, pins: { data: [40, 400], lang: [10, 10] } });
  assert.equal(r3.pinsApplied, false);
  const rec = await doc(`users/alice/frames/it__${FRAME}`);
  assert.deepEqual(rec.pins, {}, "the reflow's cleared pins stay cleared");
  assert.equal(rec.settings, settingsAfterReflow);
  assert.equal(rec.ack.displayVersion, stale, "the stale ack is still recorded");
});

test("a save waits on verification but never fails because of it", async () => {
  const A = task("A"), B = task("B"), C = task("C");
  await seed("it", A);
  await sf.acceptCurrent(alice, "it");
  sf.limits.compileTimeoutMs = 200;
  h.setData(({ id }) => id === B ? { status: 200, body: envelope({}), delayMs: 1_000 } : { status: 200, body: envelope({}) });
  const saved = await save("it", B);
  assert.equal(saved.taskId, B);
  assert.deepEqual(await ids("it"), [A], "timed out: not accepted");
  h.setData(() => ({ status: 200, body: envelope(null, [{ message: "x" }]) }));
  const saved2 = await save("it", C);
  assert.equal(saved2.taskId, C);
  assert.deepEqual(await ids("it"), [A], "rejected: not accepted");
});

test("idempotence: the same task id, a metadata edit, or a recompile adds nothing", async () => {
  const A = task("A");
  await seed("it", A);
  await sf.acceptCurrent(alice, "it");
  await save("it", A);
  await core.updateItem({ auth: alice, id: "it", name: "Renamed" });
  await sf.acceptCurrent(alice, "it");
  assert.equal((await acceptance("it")).seq, 1);
  const item = await doc(itemPath("alice", "it"));
  assert.deepEqual(sf.acceptanceWrites(item, A, 9, 0), {}, "a regeneration to the same program adds nothing");
});

test("other languages: no acceptance field and no verification", async () => {
  const t1 = h.addTask({ lang: "0175", code: { root: "x" } }), t2 = h.addTask({ lang: "0175", code: { root: "y" } });
  await h.db.doc(itemPath("alice", "other")).set({ lang: "0175", name: "x", client: "console", help: "[]", created: 1, updated: 2, mark: 1, upstreamLangs: [], taskId: t1 });
  const before = h.calls.filter(c => c.path.startsWith("/data")).length;
  await save("other", t2);
  assert.equal((await doc(itemPath("alice", "other"))).acceptance, undefined);
  assert.equal(h.calls.filter(c => c.path.startsWith("/data")).length, before);
  assert.deepEqual(sf.acceptanceWrites({ lang: "0175" }, t2, 2, 0), {});
  await assert.rejects(sf.softwareFrame(alice, "other", FRAME), (e: any) => e.reason === "not-software-view");
});

test("auth: another user's item and free-plan callers are refused; tokens stay out of URLs", async () => {
  const A = task("A");
  await seed("it", A);
  const mark = h.calls.length;
  await assert.rejects(sf.softwareFrame(bob, "it", FRAME), (e: any) => e.code === "not_found");
  await assert.rejects(sf.softwareFrame({ ...alice, freePlan: true }, "it", FRAME), (e: any) => e.code === "forbidden");
  await assert.rejects(sf.softwareFrame(alice, "it", "bad id!"), (e: any) => e.reason === "invalid-frame-id");
  await sf.softwareFrame(alice, "it", FRAME);
  const mine = h.calls.slice(mark).filter(c => c.path.startsWith("/data") || c.path.startsWith("/compile"));
  assert.ok(mine.length > 0);
  for (const c of mine) assert.ok(!/access_token/.test(c.path), "no token in the URL");
  assert.ok(compiles.every(c => c.authorization === alice.token));
});

test("GraphQL: softwareFrame, acknowledgeFrame, setSoftwareFrame and softwareFrames round-trip", async () => {
  const A = task("A");
  await seed("it", A);
  const auth = { token: alice.token };
  const q = await h.gql(`query($i:String!,$f:String!){softwareFrame(itemId:$i,frameId:$f){viewId taskId displayVersion state data error}}`, { i: "it", f: FRAME }, auth);
  assert.equal(q.status, 200, JSON.stringify(q.body.errors ?? null));
  const f = q.body.data.softwareFrame;
  assert.equal(f.taskId, A);
  assert.equal(JSON.parse(f.data).type, "software-view");
  const ack = await h.gql(`mutation($i:String!,$f:String!,$v:String!,$t:String!,$d:Int!,$p:String){acknowledgeFrame(itemId:$i,frameId:$f,viewId:$v,taskId:$t,displayVersion:$d,pins:$p){state pinsApplied}}`,
    { i: "it", f: FRAME, v: f.viewId, t: f.taskId, d: f.displayVersion, p: JSON.stringify({ data: [1, 2] }) }, auth);
  assert.deepEqual(ack.body.data.acknowledgeFrame, { state: "pending", pinsApplied: true });
  const set = await h.gql(`mutation($i:String!,$f:String!,$s:String!){setSoftwareFrame(itemId:$i,frameId:$f,settings:$s){viewId state record}}`,
    { i: "it", f: FRAME, s: JSON.stringify({ overrides: { level: "FUNCTION" } }) }, auth);
  assert.equal(JSON.parse(set.body.data.setSoftwareFrame.record).overrides.default.level, "FUNCTION");
  const bad = await h.gql(`mutation($i:String!,$f:String!,$s:String!){setSoftwareFrame(itemId:$i,frameId:$f,settings:$s){viewId}}`, { i: "it", f: FRAME, s: "{nope" }, auth);
  assert.equal(bad.body.errors?.[0]?.extensions?.code, "invalid_input");
  const list = await h.gql(`query($i:String!){softwareFrames(itemId:$i){frameId viewId displayVersion state displayedTaskId}}`, { i: "it" }, auth);
  assert.equal(list.body.data.softwareFrames.length, 1);
  assert.equal(list.body.data.softwareFrames[0].displayedTaskId, A);
});

test("softwareAcceptance: the log newest last, read only, with the owner and kind checks", async () => {
  const A = task("A"), B = task("B");
  await seed("it", A);
  assert.deepEqual(await sf.softwareAcceptance(alice, "it"), [], "nothing accepted yet, and no repair");
  await sf.acceptCurrent(alice, "it");
  await save("it", B);
  await sf.acceptCurrent(alice, "it");
  const before = JSON.stringify(await doc(itemPath("alice", "it")));
  const log = await sf.softwareAcceptance(alice, "it");
  assert.deepEqual(log.map((e: any) => [e.seq, e.taskId]), [[1, A], [2, B]]);
  assert.ok(log.every((e: any) => typeof e.at === "number" && !("contentRevision" in e)));
  assert.equal(JSON.stringify(await doc(itemPath("alice", "it"))), before, "reads only");
  await assert.rejects(sf.softwareAcceptance(bob, "it"), (e: any) => e.code === "not_found");
  await assert.rejects(sf.softwareAcceptance({ ...alice, freePlan: true }, "it"), (e: any) => e.code === "forbidden");
  await h.db.doc(itemPath("alice", "sheet")).set({ lang: "0179", name: "S", taskId: A });
  await assert.rejects(sf.softwareAcceptance(alice, "sheet"), (e: any) => e.reason === "not-software-view");
  const q = await h.gql(`query($i:String!){softwareAcceptance(itemId:$i){seq taskId at}}`, { i: "it" }, { token: alice.token });
  assert.equal(q.status, 200, JSON.stringify(q.body.errors ?? null));
  assert.deepEqual(q.body.data.softwareAcceptance.map((e: any) => e.taskId), [A, B]);
});

test("pins: fractional Figma coordinates pass through to the interpreter", async () => {
  const A = task("A");
  await seed("it", A);
  const f = await sf.softwareFrame(alice, "it", FRAME);
  const r = await sf.acknowledgeFrame(alice, { itemId: "it", frameId: FRAME, viewId: f.viewId, taskId: f.taskId, displayVersion: f.displayVersion, pins: { data: [40.5, -12.25] } });
  assert.equal(r.pinsApplied, true);
  await sf.softwareFrame(alice, "it", FRAME);
  assert.deepEqual(compiles.at(-1).data.pins, { data: [40.5, -12.25] });
});

test("ordering: a delayed verification of B can't accept a later B (B, C, B)", async () => {
  const A = task("A"), B = task("B"), C = task("C");
  await seed("it", A);
  await sf.acceptCurrent(alice, "it");
  const ref = h.db.doc(itemPath("alice", "it"));
  await ref.update({ taskId: B, contentRevision: 2 });
  h.setData(({ id }) => ({ status: 200, body: envelope({}), delayMs: id === B ? 300 : 0 }));
  const first = sf.acceptCurrent(alice, "it"); // verifies B at revision 2
  await new Promise(r => setTimeout(r, 50));
  await ref.update({ taskId: C, contentRevision: 3 });
  await ref.update({ taskId: B, contentRevision: 4 });
  await first;
  assert.deepEqual(await ids("it"), [A], "the first B's verification doesn't accept the later B");
  await sf.acceptCurrent(alice, "it"); // the later B's own verification
  const a = await acceptance("it");
  assert.deepEqual(a.recent.map((e: any) => [e.taskId, e.contentRevision]), [[A, 1], [B, 4]]);
});

test("a shared copy starts with an empty log; its first acceptance is its own", async () => {
  const A = task("A"), B = task("B");
  await h.db.doc("users/alice").set({ uid: "alice" });
  await h.db.doc("users/bob").set({ uid: "bob" });
  await seed("it", A);
  await sf.acceptCurrent(alice, "it");
  await save("it", B);
  assert.equal((await acceptance("it")).seq, 2);
  const shared = await core.shareItem({ auth: alice, itemId: "it", targetUserId: "bob" });
  assert.equal(shared.success, true, shared.message);
  const copyPath = itemPath("bob", shared.newItemId);
  assert.equal((await doc(copyPath)).acceptance, undefined, "the sender's log isn't copied");
  await core.getItem({ auth: bob, id: shared.newItemId }); // re-posts the task under bob
  await sf.softwareFrame(bob, shared.newItemId, FRAME);
  const a = sf.acceptanceOf(await doc(copyPath));
  assert.equal(a.seq, 1);
  assert.equal(a.recent[0].taskId, (await doc(copyPath)).taskId);
});

test("a claimed copy starts with an empty log", async () => {
  const A = task("A");
  await h.db.doc("users/alice").set({ uid: "alice" });
  const live = { freePlan: true, sessionNamespace: "ws-a", expiresAt: Date.now() + 3_600_000 };
  await h.db.doc(`users/${TRIAL_UID}/items/trial-it`).set({
    id: "trial-it", name: "Backend", lang: "0189", mark: 1, help: "[]", client: "mcp", created: 1, updated: 1, taskId: A, code: { root: "A" },
    contentRevision: 3, acceptance: { seq: 3, recent: [{ seq: 3, taskId: A, contentRevision: 3, at: 1 }] }, ...live,
  });
  const out = await h.gql(`mutation($t:String!){ claimFreePlanSession(token:$t){ transferred items { id lang } } }`,
    { t: await mintClaimToken({ sessionNamespace: "ws-a", sessionUuid: "u-1" }) }, { token: alice.token });
  assert.equal(out.status, 200, JSON.stringify(out.body.errors ?? null));
  const claimed = out.body.data.claimFreePlanSession.items.find((i: any) => i.lang === "0189" || i.lang === "L0189");
  assert.ok(claimed, JSON.stringify(out.body.data));
  assert.equal((await doc(itemPath("alice", claimed.id))).acceptance, undefined);
});
