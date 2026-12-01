// The console transition contract (docs/respondent-sessions-transition.md): the ordinary claim
// (core/src/claims.ts claimFreePlanSession, claimPlan) keeps a survey response's demonstrated
// session, copies any other survey response without one and reports it, and refuses the whole
// claim on uncertain evidence; revisions after a claim keep that session; Copy and Share stay
// fresh responses. Through the console's GraphQL handlers, against the Firestore emulator, with
// L0182 parsed from the offline fixture.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf, ok } from "./helpers";

let h: Harness;
let core: any;
let parseCode: any;
let mintClaimToken: any;
before(async () => {
  h = await start();
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/respondent-session")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
  ({ mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token"));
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
const alice = { uid: "alice", token: userToken("alice") };
const BOB = "b0b".padEnd(40, "0");
const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["parks"]]]..';
const REVISED = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["libraries"]]]..';
const SESSIONLESS = 'survey [id "civic-priorities" response [choices ["parks"]]]..';
const fenced = (src: string) => "```\n" + src + "\n```";
const fold = async (src: string, itemId?: string) => {
  const r = await parseCode({ lang: "0182", src, publicValues: itemId ? { itemId } : {} });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const live = { freePlan: true, sessionNamespace: "ws-a", expiresAt: Date.now() + 3_600_000 };
const ref = (uid: string, id: string) => h.db.doc(`users/${uid}/items/${id}`);
const itemDoc = async (uid: string, id: string) => (await ref(uid, id).get()).data() ?? null;
const itemsOf = async (uid: string) => (await h.db.collection(`users/${uid}/items`).get()).docs.map((d: any) => d.data());
const trialState = async () => (await h.db.collection(`users/${TRIAL_UID}/items`).get()).docs.map((d: any) => ({ id: d.id, data: d.data(), at: d.updateTime.toMillis() }));

// A trial survey response: its program folded with `foldWith` (null: unfolded), its stored session.
const survey = async (id: string, { src = PROGRAM, foldWith = id as string | null, session = undefined as string | undefined, extra = {} as Record<string, unknown> } = {}) => {
  const code = await fold(src, foldWith ?? undefined);
  const doc: Record<string, unknown> = { id, name: id, lang: "0182", mark: 1, help: "[]", client: "mcp", created: 1, updated: 1, taskId: h.addTask({ lang: "0182", code }), code, ...live, ...extra };
  if (session !== undefined) doc.respondentSession = session;
  await ref(TRIAL_UID, id).set(doc);
};
const ordinary = async (id: string, extra: Record<string, unknown> = {}) => {
  const code = { root: 1, "1": { tag: "PROG", elts: [] }, id };
  await ref(TRIAL_UID, id).set({ id, name: id, lang: "0175", mark: 1, help: "[]", client: "mcp", created: 1, updated: 1, taskId: h.addTask({ lang: "0175", code }), code, ...live, ...extra });
};

const claim = async (workspace = "ws-a") => h.gql(`mutation($t:String!){
  claimFreePlanSession(token:$t){ transferred items { id lang } sessions { id sourceId disposition } }
}`, { t: await mintClaimToken({ sessionNamespace: workspace, sessionUuid: "u-1" }) }, ALICE);
const bySource = (out: any) => Object.fromEntries(out.sessions.map((s: any) => [s.sourceId, s]));
const startGeneration = (vars: Record<string, unknown>) => h.gql(`mutation($itemId:String,$lang:String!,$prompt:String!,$modification:String!,$currentSrc:String){
  startCodeGeneration(itemId:$itemId, lang:$lang, prompt:$prompt, modification:$modification, currentSrc:$currentSrc, client:"console"){ itemId status } }`,
{ lang: "0182", prompt: "Change my answer to libraries.", modification: "Change my answer to libraries.", ...vars }, ALICE);

test("a mixed workspace: ordinary items copied as before; each survey response keeps its demonstrated session or is reported", async () => {
  await ordinary("item-o");
  await survey("item-k");                                           // its own id, stored
  await survey("item-i");                                           // its own id, not stored yet
  await ref(TRIAL_UID, "item-k").update({ respondentSession: "item-k" });
  await survey("item-h", { foldWith: "item-elsewhere" });           // a historical copy
  await survey("item-n", { src: SESSIONLESS, foldWith: null });     // no session at all
  await survey("item-x", { session: "item-other" });                // stored session isn't the program's
  await ref(TRIAL_UID, "item-e").set({ id: "item-e", name: "empty", lang: "0182", mark: 1, client: "mcp", created: 1, updated: 1, taskId: null, ...live });
  const before = await trialState();
  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 7);
  const s = bySource(out);
  assert.deepEqual(Object.fromEntries(Object.entries(s).map(([k, v]: any) => [k, v.disposition])), {
    "item-k": "session-kept", "item-i": "session-kept", "item-e": "session-kept",
    "item-h": "historical-copy", "item-n": "sessionless", "item-x": "not-session-source",
  });
  // The kept sessions: the source's, on a new item holding the same program.
  for (const [src, S] of [["item-k", "item-k"], ["item-i", "item-i"]]) {
    const d = await itemDoc("alice", s[src].id);
    assert.notEqual(s[src].id, src);
    assert.equal(d.respondentSession, S, src);
    assert.deepEqual(core.surveySessions(d.code), [S], src);
    assert.equal(core.surveyForm(d.code).responses, 1, `${src}: the answer is kept`);
  }
  assert.equal((await itemDoc("alice", s["item-e"].id)).respondentSession, "item-e");
  // The others carry no session: none is drawn or invented for them.
  for (const src of ["item-h", "item-n", "item-x"]) assert.equal((await itemDoc("alice", s[src].id)).respondentSession, undefined, src);
  assert.deepEqual(core.surveySessions((await itemDoc("alice", s["item-h"].id)).code), ["item-elsewhere"]);
  // The ordinary item: copied as before, no session.
  const o = (await itemsOf("alice")).find((i: any) => i.lang === "0175");
  assert.equal(o.respondentSession, undefined);
  // The workspace's items are only read.
  assert.deepEqual(await trialState(), before);
});

test("a claimed response keeps its session through a revision; a copy without one stays unrevisable", async () => {
  await survey("item-i");
  await survey("item-h", { foldWith: "item-elsewhere" });
  const out = ok(await claim()).claimFreePlanSession;
  const kept = bySource(out)["item-i"].id;
  const historical = bySource(out)["item-h"].id;
  // The claimant opens it (its task is posted under them), then revises it.
  assert.ok((await core.getItem({ auth: alice, id: kept })).taskId);
  h.setLlm(() => fenced(REVISED));
  ok(await startGeneration({ itemId: kept, currentSrc: PROGRAM }));
  await h.drainJobs();
  const d = await itemDoc("alice", kept);
  assert.equal(d.generationStatus, "ready", d.generationError);
  assert.equal(d.respondentSession, "item-i");
  assert.deepEqual(core.surveySessions(d.code), ["item-i"]);
  assert.match(JSON.stringify(d.code), /libraries/);
  // A program carrying the new item's own id instead is refused: the session isn't re-drawn.
  const own = h.addTask({ lang: "0182", code: await fold(PROGRAM, kept) });
  await assert.rejects(core.updateItem({ auth: alice, id: kept, taskId: own }), (e: any) => e.reason === "respondent-session-mismatch");
  // The historical copy: revisions refused, as for its source; no session is established.
  assert.ok((await core.getItem({ auth: alice, id: historical })).taskId);
  const refused = errorOf(await startGeneration({ itemId: historical, currentSrc: PROGRAM }));
  assert.equal(refused.extensions?.conflictReason, "respondent-session-historical-copy");
  assert.match(refused.message, /start a new response/);
  assert.doesNotMatch(refused.message, /continued/);
  await h.drainJobs();
  const hd = await itemDoc("alice", historical);
  assert.equal(hd.respondentSession, undefined);
  assert.deepEqual(core.surveySessions(hd.code), ["item-elsewhere"]);
});

test("uncertain evidence refuses the whole claim before anything is copied", async () => {
  const cases: Array<[string, () => Promise<void>, RegExp]> = [
    ["an unreadable task", () => ref(TRIAL_UID, "item-u").set({ id: "item-u", name: "u", lang: "0182", mark: 1, client: "mcp", created: 1, updated: 1, taskId: "no-such-task", ...live }), /couldn't be read/],
    ["a survey labelled otherwise", () => survey("item-u", { extra: { lang: "0175" } }), /language and its program's disagree/],
    ["an ordinary task labelled a survey", () => ordinary("item-u", { lang: "0182" }), /language and its program's disagree/],
    ["a cached program with no task", () => ref(TRIAL_UID, "item-u").set({ id: "item-u", name: "u", lang: "0182", mark: 1, client: "mcp", created: 1, updated: 1, taskId: null, code: { root: 1 }, ...live }), /couldn't be checked against its task/],
  ];
  for (const [name, make, why] of cases) {
    await h.resetFirestore();
    await h.db.doc("users/alice").set({ uid: "alice" });
    await ordinary("item-o");
    await survey("item-i");
    await make();
    const before = await trialState();
    assert.match(errorOf(await claim()).message, why, name);
    assert.equal((await itemsOf("alice")).length, 0, name);
    assert.deepEqual(await trialState(), before, name);
  }
});

test("Copy and Share stay fresh responses: a new session, no answer", async () => {
  await survey("item-i");
  const out = ok(await claim()).claimFreePlanSession;
  const kept = bySource(out)["item-i"].id;
  assert.ok((await core.getItem({ auth: alice, id: kept })).taskId);
  const taskId = (await itemDoc("alice", kept)).taskId;
  // The Copy menu, naming its source item.
  const copy = ok(await h.gql(`mutation($lang:String!,$taskId:String,$sourceItemId:String){
    createItem(lang:$lang,taskId:$taskId,help:"[]",isPublic:false,client:"console",sourceItemId:$sourceItemId){ id } }`, { lang: "0182", taskId, sourceItemId: kept }, ALICE)).createItem;
  const c = await itemDoc("alice", copy.id);
  assert.equal(c.respondentSession, copy.id);
  assert.deepEqual(core.surveyForm(c.code), { id: "civic-priorities", sessions: [copy.id], responses: 0 });
  // Share.
  const shared = ok(await h.gql(`mutation($i:String!,$t:String!){ shareItem(itemId:$i,targetUserId:$t){ success message newItemId } }`, { i: kept, t: BOB }, ALICE)).shareItem;
  assert.equal(shared.success, true, shared.message);
  const sh = await itemDoc(BOB, shared.newItemId);
  assert.equal(sh.respondentSession, shared.newItemId);
  assert.equal(core.surveyForm(sh.code).responses, 0);
  // The claimed response itself is unchanged by either.
  assert.equal((await itemDoc("alice", kept)).respondentSession, "item-i");
});

test("flag off (the default): a claim copies everything as before, never carrying a session, and reports none", async () => {
  delete process.env.RESPONDENT_SESSIONS;
  await ordinary("item-o");
  await survey("item-k", { session: "item-k" });
  await survey("item-u", { extra: { lang: "0175" } }); // would be uncertain with the flag on
  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 3);
  assert.deepEqual(out.sessions, []);
  assert.ok((await itemsOf("alice")).every((i: any) => i.respondentSession === undefined));
});
