// Fresh copies of a survey response (core/src/respondent-copy.ts) against the Firestore emulator,
// with L0182 parsed from the offline fixture (fixtures/l0182) and the backend faked by the
// harness. Not wired to Copy or Share; called directly.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";

let h: Harness;
let core: any;
let parseCode: any;
before(async () => {
  h = await start();
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/respondent-session")),
    ...(await import("@graffiticode-app/core/respondent-copy")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  process.env.RESPONDENT_SESSIONS = "on";
  await h.db.doc("users/alice").set({ uid: "alice" });
  await h.db.doc("users/carol").set({ uid: "carol" });
});
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

const alice = { uid: "alice", token: userToken("alice") };
const carol = { uid: "carol", token: userToken("carol") };
const ANSWERED = (id = "civic-priorities") => `survey [id "${id}" session-id get-val-public "itemId" response [choices ["parks" "libraries"]]]..`;
const fold = async (src: string, itemId = "x") => {
  const r = await parseCode({ lang: "0182", src, publicValues: { itemId } });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const ref = (uid: string, id: string) => h.db.doc(`users/${uid}/items/${id}`);
const itemDoc = async (uid: string, id: string) => (await ref(uid, id).get()).data() ?? null;
const itemsOf = async (uid: string) => (await h.db.collection(`users/${uid}/items`).get()).docs.map((d: any) => d.data());
const taskPosts = () => h.calls.filter(c => c.method === "POST" && c.path === "/task").length;

// A source item: its stored (canonical) task, and an item doc whose cached code may differ.
const seed = async (id: string, { code, cached = code, lang = "0182", taskLang = lang, extra = {} }: { code: any; cached?: any; lang?: string; taskLang?: string; extra?: Record<string, unknown> }) => {
  const taskId = h.addTask({ lang: taskLang, code });
  await ref("alice", id).set({
    id, name: "my survey", lang, mark: 1, isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1, taskId, code: cached,
    respondentSession: id, spec: { cached: "recipe" },
    help: JSON.stringify([{ role: "user", content: "I pick parks" }, { role: "assistant", content: "Recorded." }]),
    ...extra,
  });
  return taskId;
};
// The source exactly as stored, to check it is never written.
const snapshot = async (id: string) => { const s = await ref("alice", id).get(); return { data: s.data(), at: s.updateTime.toMillis() }; };

// A crafted folded pool around a survey's attribute list (for forms the parser may not make).
const pool = (attrs: Array<{ tag: string; arg: any }>, surveys = 1) => {
  const p: Record<string, any> = {};
  let n = 1;
  const add = (node: any) => { const k = n++; p[String(k)] = node; return k; };
  const ids = attrs.map(a => add({ tag: a.tag, elts: [add(a.arg)] }));
  const list = add({ tag: "LIST", elts: ids });
  const sv = Array.from({ length: surveys }, () => add({ tag: "SURVEY", elts: [list] }));
  const exprs = add({ tag: "EXPRS", elts: sv });
  p.root = add({ tag: "PROG", elts: [exprs] });
  return p;
};
const STR = (s: string) => ({ tag: "STR", elts: [s] });

// The fresh copy's invariants.
const assertFresh = async (uid: string, id: string, surveyId: string) => {
  const d = await itemDoc(uid, id);
  assert.equal(d.respondentSession, id);
  assert.deepEqual(core.surveyForm(d.code), { id: surveyId, sessions: [id], responses: 0 });
  assert.equal(d.help, "[]");
  assert.equal(d.spec, undefined);
  assert.equal(d.lang, "0182");
  assert.equal((await ref(uid, id).collection("versions").get()).size, 0);
  return d;
};

test("Copy: a new item with its own session and no answers, chat or recipe; the source unchanged", async () => {
  await seed("item-src", { code: await fold(ANSWERED(), "item-src") });
  const before = await snapshot("item-src");
  const out = await core.copyRespondentItem({ auth: alice, itemId: "item-src" });
  assert.notEqual(out.id, "item-src");
  const d = await assertFresh("alice", out.id, "civic-priorities");
  assert.equal(d.taskId, out.taskId);
  assert.notEqual(out.taskId, before.data.taskId);
  assert.deepEqual(d.copiedFrom, { item: "item-src" });
  // The new task is the reconstruction.
  assert.deepEqual(core.surveyForm((await core.taskHead(out.taskId, alice)).code), { id: "civic-priorities", sessions: [out.id], responses: 0 });
  assert.deepEqual(await snapshot("item-src"), before);
});

test("the survey reference is kept exactly: a named version stays named, a bare id bare; a sessionless source copies too", async () => {
  for (const [id, surveyId, src] of [
    ["item-named", "civic-priorities-7", ANSWERED("civic-priorities-7")],
    ["item-bare", "team-retro", ANSWERED("team-retro")],
    ["item-sessionless", "civic-priorities", 'survey [id "civic-priorities" response [choices ["parks"]]]..'],
  ]) {
    await seed(id, { code: await fold(src, id) });
    const out = await core.copyRespondentItem({ auth: alice, itemId: id });
    await assertFresh("alice", out.id, surveyId);
  }
});

test("unsupported programs are refused, naming why, before anything is created", async () => {
  const S = STR("civic-priorities");
  const cases: Array<[string, any, RegExp]> = [
    ["two surveys", pool([{ tag: "ID", arg: S }], 2), /exactly one survey/],
    ["two session-ids", pool([{ tag: "ID", arg: S }, { tag: "SESSION_ID", arg: STR("a") }, { tag: "SESSION_ID", arg: STR("b") }]), /more than one session-id/],
    ["a computed attribute", pool([{ tag: "ID", arg: S }, { tag: "SESSION_ID", arg: { tag: "GET_VAL_PUBLIC", elts: [] } }]), /exactly one survey/],
    ["an unknown attribute", pool([{ tag: "ID", arg: S }, { tag: "PRINT", arg: STR("x") }]), /exactly one survey/],
    ["an id that can't be written back", pool([{ tag: "ID", arg: STR('civic"priorities') }]), /can't be written back/],
  ];
  for (const [name, code, why] of cases) {
    await seed("item-bad", { code });
    const items = (await itemsOf("alice")).length;
    const posts = taskPosts();
    await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-bad" }), (e: any) => e.reason === "respondent-copy-unsupported" && why.test(e.message), name);
    assert.equal((await itemsOf("alice")).length, items, name);
    assert.equal(taskPosts(), posts, name);
  }
  // No program at all.
  await ref("alice", "item-empty").set({ id: "item-empty", lang: "0182", taskId: null, respondentSession: "item-empty" });
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-empty" }), (e: any) => e.reason === "respondent-copy-unsupported" && /no program/.test(e.message));
});

test("the canonical task decides, never the cached code; unreadable evidence refuses", async () => {
  const good = await fold(ANSWERED(), "item-c1");
  const multi = pool([{ tag: "ID", arg: STR("civic-priorities") }], 2);
  // Cached code fine, canonical task unsupported: refused.
  await seed("item-c1", { code: multi, cached: good });
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-c1" }), (e: any) => e.reason === "respondent-copy-unsupported");
  // Cached code unsupported, canonical task fine: copied.
  await seed("item-c2", { code: await fold(ANSWERED(), "item-c2"), cached: multi });
  await assertFresh("alice", (await core.copyRespondentItem({ auth: alice, itemId: "item-c2" })).id, "civic-priorities");
  // The task can't be read.
  await ref("alice", "item-c3").set({ id: "item-c3", lang: "0182", taskId: "no-such-task", respondentSession: "item-c3", code: good });
  const items = (await itemsOf("alice")).length;
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-c3" }), (e: any) => e.reason === "respondent-session-program-unavailable");
  assert.equal((await itemsOf("alice")).length, items);
});

test("only survey responses: a label that disagrees with the task is refused; other languages aren't this path's", async () => {
  await seed("item-l1", { code: await fold(ANSWERED(), "item-l1"), lang: "0175", taskLang: "0182" });
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-l1" }), (e: any) => e.reason === "respondent-session-language-mismatch");
  await seed("item-l2", { code: { root: 1, "1": { tag: "PROG", elts: [] } }, lang: "0182", taskLang: "0175" });
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-l2" }), (e: any) => e.reason === "respondent-session-language-mismatch");
  await seed("item-l3", { code: { root: 1, "1": { tag: "PROG", elts: [] } }, lang: "0175" });
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-l3" }), (e: any) => e.reason === "respondent-copy-not-applicable");
});

test("Share: a fresh copy in the recipient's items, its task posted on their first read; the source unchanged", async () => {
  await seed("item-sh", { code: await fold(ANSWERED("civic-priorities-3"), "item-sh") });
  const before = await snapshot("item-sh");
  const out = await core.shareRespondentItem({ auth: alice, itemId: "item-sh", targetUserId: "carol" });
  const d = await assertFresh("carol", out.id, "civic-priorities-3");
  assert.equal(d.taskId, null);
  assert.equal(d.sharedFrom, "alice");
  assert.deepEqual((await h.db.doc("users/alice").get()).data().sharedItems["item-sh"].sharedWith, ["carol"]);
  assert.deepEqual(await snapshot("item-sh"), before);
  // Carol's first read posts the reconstruction under her.
  const read = await core.getItem({ auth: carol, id: out.id });
  assert.ok(read.taskId);
  assert.deepEqual(core.surveyForm((await core.taskHead(read.taskId, carol)).code), { id: "civic-priorities-3", sessions: [out.id], responses: 0 });
  // A missing recipient, or a free-plan sharer: nothing is created.
  await assert.rejects(core.shareRespondentItem({ auth: alice, itemId: "item-sh", targetUserId: "nobody" }), /not found/i);
  await assert.rejects(core.shareRespondentItem({ auth: { ...alice, freePlan: true }, itemId: "item-sh", targetUserId: "carol" }), /full account/i);
  assert.equal((await itemsOf("carol")).length, 1);
});

test("off with the flag off; a hidden or missing source is not found", async () => {
  await seed("item-off", { code: await fold(ANSWERED(), "item-off") });
  delete process.env.RESPONDENT_SESSIONS;
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-off" }), (e: any) => e.reason === "respondent-copy-not-applicable");
  process.env.RESPONDENT_SESSIONS = "on";
  await seed("item-dest", { code: await fold(ANSWERED(), "item-dest"), extra: { continuation: { state: "pending", opId: "op", namespace: "production" } } });
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-dest" }), /not found/i);
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-none" }), /not found/i);
  assert.equal((await itemsOf("alice")).length, 2);
});

// Review regressions (cab43557).
test("Copy keeps ordinary Copy's allowance: a refused account gets no item and no task; a copy is counted once", async () => {
  await seed("item-g", { code: await fold(ANSWERED(), "item-g") });
  // A successful copy is billed as createItem bills a copied item.
  const out = await core.copyRespondentItem({ auth: alice, itemId: "item-g" });
  assert.equal((await itemDoc("alice", out.id)).billed, true);
  assert.equal((await h.db.doc("usage/alice").get()).data().currentMonthTotal, 1);
  // At the free tier's cap (its usage records say so too, so the self-heal agrees): refused.
  await h.db.collection("usage").add({ userId: "alice", type: "item_created", units: 24, createdAt: new Date() });
  await h.db.doc("usage/alice").update({ currentMonthTotal: 25 });
  const items = (await itemsOf("alice")).length;
  const posts = taskPosts();
  await assert.rejects(core.copyRespondentItem({ auth: alice, itemId: "item-g" }), /limit|includes/i);
  assert.equal((await itemsOf("alice")).length, items);
  assert.equal(taskPosts(), posts);
});

test("Share never goes to the shared trial account: nothing is created there", async () => {
  await seed("item-t", { code: await fold(ANSWERED(), "item-t") });
  await h.db.doc(`users/${TRIAL_UID}`).set({ uid: TRIAL_UID }, { merge: true });
  const before = (await h.db.collection(`users/${TRIAL_UID}/items`).get()).size;
  await assert.rejects(core.shareRespondentItem({ auth: alice, itemId: "item-t", targetUserId: TRIAL_UID }), /not found/i);
  assert.equal((await h.db.collection(`users/${TRIAL_UID}/items`).get()).size, before);
  assert.equal((await h.db.doc("users/alice").get()).data().sharedItems, undefined);
});

test("Share tracking reads no inherited property, and keeps earlier records", async () => {
  await h.db.doc("users/dave").set({ uid: "dave" });
  await h.db.doc("users/alice").set({ sharedItems: { other: { sharedWith: ["dave"], sharedAt: { dave: 1 } } } }, { merge: true });
  for (const id of ["constructor", "toString", "hasOwnProperty"]) {
    await seed(id, { code: await fold(ANSWERED(), id) });
    await core.shareRespondentItem({ auth: alice, itemId: id, targetUserId: "carol" });
    await core.shareRespondentItem({ auth: alice, itemId: id, targetUserId: "dave" });
    await core.shareRespondentItem({ auth: alice, itemId: id, targetUserId: "carol" });
    const rec = (await h.db.doc("users/alice").get()).data().sharedItems[id];
    assert.deepEqual(rec.sharedWith, ["carol", "dave"], id);
    assert.deepEqual(Object.keys(rec.sharedAt).sort(), ["carol", "dave"], id);
  }
  assert.deepEqual((await h.db.doc("users/alice").get()).data().sharedItems.other, { sharedWith: ["dave"], sharedAt: { dave: 1 } });
  assert.equal((await itemsOf("carol")).length, 6);
  assert.equal((await itemsOf("dave")).length, 3);
});

test("Share commits the recipient's item and the sender's record together", async () => {
  await seed("item-at", { code: await fold(ANSWERED(), "item-at") });
  // The recipient vanishes after validation, before the commit: neither write lands.
  const db = h.db;
  const realRun = db.runTransaction.bind(db);
  let removed = false;
  (db as any).runTransaction = async (fn: any) => {
    if (!removed) { removed = true; await db.doc("users/carol").delete(); }
    return realRun(fn);
  };
  try {
    await assert.rejects(core.shareRespondentItem({ auth: alice, itemId: "item-at", targetUserId: "carol" }), /not found/i);
  } finally {
    (db as any).runTransaction = realRun;
  }
  assert.equal((await itemsOf("carol")).length, 0);
  assert.equal((await h.db.doc("users/alice").get()).data().sharedItems, undefined);
});
