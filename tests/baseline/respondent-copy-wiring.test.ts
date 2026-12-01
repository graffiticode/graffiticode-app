// Copy and Share wired to the fresh-copy helpers (core/src/items.ts createItem with sourceItemId,
// and shareItem; core/src/respondent-copy.ts), through the console's GraphQL handlers as the
// Copy menu and the Share dialog call them, against the Firestore emulator with L0182 parsed
// from the offline fixture. RESPONDENT_SESSIONS is off by default: with it off, both behave as
// before.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf, ok } from "./helpers";

let h: Harness;
let core: any;
let parseCode: any;
before(async () => {
  h = await start();
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/respondent-session")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  process.env.RESPONDENT_SESSIONS = "on";
  await h.db.doc("users/alice").set({ uid: "alice" });
  await h.db.doc(`users/${BOB}`).set({ uid: BOB });
});
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

const ALICE = { token: userToken("alice") };
// The Share dialog takes an exact 40-hex account id.
const BOB = "b0b".padEnd(40, "0");
const ANSWERED = 'survey [id "civic-priorities-7" session-id get-val-public "itemId" response [choices ["parks"]]]..';
const fold = async (src: string, itemId: string) => {
  const r = await parseCode({ lang: "0182", src, publicValues: { itemId } });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const ref = (uid: string, id: string) => h.db.doc(`users/${uid}/items/${id}`);
const itemDoc = async (uid: string, id: string) => (await ref(uid, id).get()).data() ?? null;
const itemsOf = async (uid: string) => (await h.db.collection(`users/${uid}/items`).get()).docs.map((d: any) => d.data());
const snapshot = async (id: string) => { const s = await ref("alice", id).get(); return { data: s.data(), at: s.updateTime.toMillis() }; };

// A survey response in alice's items, answered, with a chat transcript.
const seedResponse = async (id: string, { lang = "0182", src = ANSWERED, code: given = null as any } = {}) => {
  const code = given ?? await fold(src, id);
  const taskId = h.addTask({ lang: "0182", code });
  await ref("alice", id).set({
    id, name: "my survey", lang, mark: 1, isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1, taskId, code,
    respondentSession: id, help: JSON.stringify([{ role: "user", content: "I pick parks" }]),
  });
  return taskId;
};
// An ordinary item.
const seedOrdinary = async (id: string) => {
  const code = { root: 1, "1": { tag: "PROG", elts: [] } };
  const taskId = h.addTask({ lang: "0175", code });
  await ref("alice", id).set({ id, name: "a passage", lang: "0175", mark: 1, isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1, taskId, code, help: "[]" });
  return taskId;
};

// The Copy menu (ItemsNav handleCopyItem → fetchers createItem).
const copyMenu = (vars: Record<string, unknown>) => h.gql(`mutation($lang:String!,$name:String,$taskId:String,$help:String,$client:String,$sourceItemId:String){
  createItem(lang:$lang,name:$name,taskId:$taskId,help:$help,isPublic:false,client:$client,sourceItemId:$sourceItemId){ id taskId name lang }
}`, { help: "[]", client: "console", ...vars }, ALICE);
// The Share dialog (ShareItemDialog → fetchers shareItem).
const shareDialog = (itemId: string, targetUserId = BOB) => h.gql(`mutation($itemId:String!,$targetUserId:String!){
  shareItem(itemId:$itemId,targetUserId:$targetUserId){ success message newItemId }
}`, { itemId, targetUserId }, ALICE);

// A fresh copy: its own session, the survey kept exactly, no response, no chat.
const assertFresh = async (uid: string, id: string) => {
  const d = await itemDoc(uid, id);
  assert.equal(d.respondentSession, id);
  assert.deepEqual(core.surveyForm(d.code), { id: "civic-priorities-7", sessions: [id], responses: 0 });
  assert.equal(d.help, "[]");
  return d;
};

test("Copy menu, flag on: a survey response's copy is a fresh one made from its source item; the source unchanged", async () => {
  const taskId = await seedResponse("item-a");
  const before = await snapshot("item-a");
  const out = ok(await copyMenu({ lang: "0182", name: "Copy of my survey", taskId, sourceItemId: "item-a" })).createItem;
  assert.notEqual(out.id, "item-a");
  assert.equal(out.name, "Copy of my survey");
  assert.notEqual(out.taskId, taskId);
  const d = await assertFresh("alice", out.id);
  assert.deepEqual(d.copiedFrom, { item: "item-a" });
  assert.equal(d.billed, true);
  assert.deepEqual(await snapshot("item-a"), before);
});

test("Copy menu, flag on: refused when the source isn't named, has moved on, or can't be copied fresh; nothing created", async () => {
  const taskId = await seedResponse("item-a");
  const count = async () => (await itemsOf("alice")).length;
  const n = await count();
  // No source item (an older client, or another caller with only a task): refused as before.
  assert.match(errorOf(await copyMenu({ lang: "0182", taskId })).message, /copied, shared or claimed/);
  // The item moved on since the menu showed it.
  const other = h.addTask({ lang: "0182", code: await fold(ANSWERED, "item-earlier") });
  assert.match(errorOf(await copyMenu({ lang: "0182", taskId: other, sourceItemId: "item-a" })).message, /changed since it was shown/);
  // Not in the supported form: two surveys (a folded pool, as the parser may not make one).
  const twoSurveys = await seedResponse("item-2", { code: {
    "1": { tag: "STR", elts: ["civic-priorities"] }, "2": { tag: "ID", elts: [1] }, "3": { tag: "LIST", elts: [2] },
    "4": { tag: "SURVEY", elts: [3] }, "5": { tag: "SURVEY", elts: [3] }, "6": { tag: "EXPRS", elts: [4, 5] }, "7": { tag: "PROG", elts: [6] }, root: 7,
  } });
  assert.match(errorOf(await copyMenu({ lang: "0182", taskId: twoSurveys, sourceItemId: "item-2" })).message, /supported form/);
  // A label that disagrees with the task.
  const relabelled = await seedResponse("item-l", { lang: "0175" });
  assert.ok(errorOf(await copyMenu({ lang: "0175", taskId: relabelled, sourceItemId: "item-l" })).message);
  assert.equal(await count(), n + 2);
});

test("Share dialog, flag on: the recipient gets a fresh copy, posted on their first read; the source unchanged", async () => {
  await seedResponse("item-s");
  const before = await snapshot("item-s");
  const out = ok(await shareDialog("item-s")).shareItem;
  assert.equal(out.success, true, out.message);
  const d = await assertFresh(BOB, out.newItemId);
  assert.equal(d.taskId, null);
  assert.equal(d.sharedFrom, "alice");
  assert.deepEqual((await h.db.doc("users/alice").get()).data().sharedItems["item-s"].sharedWith, [BOB]);
  assert.deepEqual(await snapshot("item-s"), before);
  const read = await core.getItem({ auth: { uid: BOB, token: userToken(BOB) }, id: out.newItemId });
  assert.deepEqual(core.surveyForm((await core.taskHead(read.taskId, { uid: BOB, token: userToken(BOB) })).code), { id: "civic-priorities-7", sessions: [out.newItemId], responses: 0 });
});

test("Share dialog, flag on: a refusal says why, and nothing is created", async () => {
  await seedResponse("item-l", { lang: "0175" });
  const out = ok(await shareDialog("item-l")).shareItem;
  assert.equal(out.success, false);
  assert.match(out.message, /language and its program's disagree/);
  // The shared trial account is never a recipient.
  await h.db.doc(`users/${TRIAL_UID}`).set({ uid: TRIAL_UID });
  await seedResponse("item-t");
  assert.equal((await core.shareItem({ auth: { uid: "alice", token: userToken("alice") }, itemId: "item-t", targetUserId: TRIAL_UID })).success, false);
  assert.equal((await itemsOf(BOB)).length, 0);
  assert.equal((await itemsOf(TRIAL_UID)).length, 0);
});

test("ordinary items copy and share as before, flag on", async () => {
  const taskId = await seedOrdinary("item-o");
  const copy = ok(await copyMenu({ lang: "0175", name: "Copy of a passage", taskId, sourceItemId: "item-o" })).createItem;
  assert.equal(copy.taskId, taskId);
  assert.equal((await itemDoc("alice", copy.id)).copiedFrom, undefined);
  const shared = ok(await shareDialog("item-o")).shareItem;
  assert.equal(shared.success, true, shared.message);
  assert.match((await itemDoc(BOB, shared.newItemId)).help, /Shared by alice/);
});

test("flag off (the default): Copy and Share of a survey response behave as before", async () => {
  delete process.env.RESPONDENT_SESSIONS;
  const taskId = await seedResponse("item-off");
  const copy = ok(await copyMenu({ lang: "0182", name: "Copy of my survey", taskId, sourceItemId: "item-off" })).createItem;
  assert.equal(copy.taskId, taskId);
  const c = await itemDoc("alice", copy.id);
  assert.equal(c.copiedFrom, undefined);
  assert.equal(c.respondentSession, undefined);
  const shared = ok(await shareDialog("item-off")).shareItem;
  assert.equal(shared.success, true, shared.message);
  const s = await itemDoc(BOB, shared.newItemId);
  assert.match(s.help, /Shared by alice/);
  assert.equal(s.respondentSession, undefined);
});

// --- review regressions (ba36e5c4) ---------------------------------------------------

test("a source-named Copy of a survey response never falls through to a template: no task, or no program, is refused", async () => {
  await seedResponse("item-n");
  // A source with no program at all, labelled as a survey.
  await ref("alice", "item-0").set({ id: "item-0", name: "empty", lang: "0182", mark: 1, client: "console", created: 1, updated: 1, taskId: null, respondentSession: "item-0" });
  const n = (await itemsOf("alice")).length;
  const llmCalls = () => h.calls.filter(c => c.path.includes("messages")).length;
  const llm = llmCalls();
  for (const [vars, why] of [
    [{ lang: "0182", sourceItemId: "item-n" }, /didn't say which version/],
    [{ lang: "0182", taskId: null, sourceItemId: "item-n" }, /didn't say which version/],
    [{ lang: "0182", sourceItemId: "item-0" }, /no program/],
  ] as const) {
    const err = errorOf(await copyMenu(vars));
    assert.match(err.message, why, JSON.stringify(vars));
    assert.equal(err.extensions?.conflictReason, "respondent-copy-unsupported", JSON.stringify(vars));
  }
  assert.equal((await itemsOf("alice")).length, n);
  assert.equal(llmCalls(), llm);
});

test("a Copy refusal reaches the menu with its reason: the GraphQL error carries it", async () => {
  const taskId = await seedResponse("item-a");
  const other = h.addTask({ lang: "0182", code: await fold(ANSWERED, "item-before") });
  const err = errorOf(await copyMenu({ lang: "0182", taskId: other, sourceItemId: "item-a" }));
  assert.equal(err.extensions?.conflictReason, "respondent-copy-unsupported");
  assert.match(err.message, /^Failed to create item: .*changed since it was shown/);
  // And a Copy not naming its source keeps the earlier refusal, with its reason too.
  assert.equal(errorOf(await copyMenu({ lang: "0182", taskId })).extensions?.conflictReason, "respondent-session-copy-unsupported");
});

// --- review regressions (404c2039) ---------------------------------------------------

test("a source-named Copy whose source is missing or hidden is refused, never taken as ordinary", async () => {
  // A hidden continuation destination, labelled as a survey.
  await seedResponse("item-h");
  await ref("alice", "item-h").update({ continuation: { state: "pending", opId: "op", namespace: "production" } });
  const n = (await itemsOf("alice")).length;
  for (const vars of [
    { lang: "0182", sourceItemId: "item-gone" },
    { lang: "0182", sourceItemId: "item-h" },
    { lang: "0182", taskId: null, sourceItemId: "item-gone" },
  ]) {
    assert.match(errorOf(await copyMenu(vars)).message, /not found/i, JSON.stringify(vars));
  }
  assert.equal((await itemsOf("alice")).length, n);
});

test("another user's item, named as the source, is not found: nothing is created", async () => {
  await h.db.doc(`users/${BOB}/items/item-b`).set({ id: "item-b", name: "bob's", lang: "0182", mark: 1, client: "console", created: 1, updated: 1, taskId: null, respondentSession: "item-b" });
  const n = (await itemsOf("alice")).length;
  assert.match(errorOf(await copyMenu({ lang: "0182", sourceItemId: "item-b" })).message, /not found/i);
  assert.equal((await itemsOf("alice")).length, n);
});
