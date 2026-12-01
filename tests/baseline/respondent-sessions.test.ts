// The respondent-session foundation and the respondent-authority route
// (core/src/respondent-session.ts, console/src/lib/respondent-authority.ts), against the
// Firestore emulator, with L0182 parsed from the offline fixture (fixtures/l0182) and every
// other dependency faked by the harness. Nothing is generated for real.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf, ok, session } from "./helpers";

let h: Harness;
let core: any;
let authority: any;
let parseCode: any;
before(async () => {
  h = await start();
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/claims")),
    ...(await import("@graffiticode-app/core/respondent-session")),
  };
  authority = await import("../../packages/console/src/lib/respondent-authority");
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
});
after(async () => { await h?.stop(); });
beforeEach(async () => { await h.resetFirestore(); process.env.RESPONDENT_SESSIONS = "on"; });
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

const ALICE = { token: userToken("alice") };
const alice = { uid: "alice", token: userToken("alice") };
const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId"]..';
const literal = (s: string) => `survey [id "civic-priorities" session-id "${s}"]..`;
const SESSIONLESS = 'survey [id "civic-priorities"]..';
const fenced = (src: string) => "```\n" + src + "\n```";

// The program as the parser folds it, with `itemId` as given.
const fold = async (src: string, itemId?: string) => {
  const r = await parseCode({ lang: "0182", src, publicValues: itemId ? { itemId } : {} });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const sessionsOf = (code: unknown) => core.surveySessions(code);
const itemDoc = async (uid: string, id: string) => (await h.db.doc(`users/${uid}/items/${id}`).get()).data();

// A seeded item: its stored program, and a task for it in the fake backend.
const seed = async (uid: string, id: string, { src, foldWith, respondentSession, extra = {} }: {
  src: string; foldWith?: string; respondentSession?: string; extra?: Record<string, unknown>;
}) => {
  const code = await fold(src, foldWith);
  const taskId = h.addTask({ lang: "0182", code });
  const doc: Record<string, unknown> = { id, name: "survey", lang: "0182", mark: 1, help: "[]", isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1, taskId, code, ...extra };
  if (respondentSession) doc.respondentSession = respondentSession;
  await h.db.doc(`users/${uid}/items/${id}`).set(doc);
  return { code, taskId };
};

const startGeneration = (auth: any, vars: Record<string, unknown>) => h.gql(`mutation($itemId:String,$lang:String!,$prompt:String!,$modification:String!,$currentSrc:String){
  startCodeGeneration(itemId:$itemId, lang:$lang, prompt:$prompt, modification:$modification, currentSrc:$currentSrc, client:"mcp"){ itemId status } }`,
{ lang: "0182", prompt: "Answer the civic priorities survey.", modification: "Answer the civic priorities survey.", ...vars }, auth);
const parseQuery = (auth: any, src: string, itemId: string) => h.gql(`query($lang:String!,$src:String!,$itemId:String){ parse(lang:$lang, src:$src, itemId:$itemId){ code errors { message } } }`,
  { lang: "0182", src, itemId }, auth);

test("a new item's session is its own id, written with its first program", async () => {
  h.setLlm(() => fenced(PROGRAM));
  const r = ok(await startGeneration(ALICE, {}));
  await h.drainJobs();
  const id = r.startCodeGeneration.itemId;
  const doc = await itemDoc("alice", id);
  assert.equal(doc.generationStatus, "ready");
  assert.equal(doc.respondentSession, id);
  assert.deepEqual(sessionsOf(doc.code), [id]);
});

test("an established (continued) session is kept through generation, the sync generator and the editor's parse", async () => {
  // A continued item T carrying session S: seeded, as only a rebinding will make one.
  const S = "session-of-another-response";
  await seed("alice", "item-T", { src: PROGRAM, foldWith: S, respondentSession: S });
  h.setLlm(() => fenced(PROGRAM));
  ok(await startGeneration(ALICE, { itemId: "item-T", currentSrc: PROGRAM }));
  await h.drainJobs();
  let doc = await itemDoc("alice", "item-T");
  assert.equal(doc.generationStatus, "ready", doc.generationError);
  assert.deepEqual(sessionsOf(doc.code), [S]);
  assert.equal(doc.respondentSession, S);
  // The synchronous generator (the console chat's generateCode) folds S too.
  const g = ok(await h.gql(`mutation($prompt:String!,$language:String!,$itemId:String){ generateCode(prompt:$prompt, language:$language, itemId:$itemId){ taskId errors { message } } }`,
    { prompt: "Answer it again.", language: "0182", itemId: "item-T" }, ALICE)).generateCode;
  assert.equal(g.errors, null);
  const posted = h.calls.filter(c => c.method === "POST" && c.path === "/task").at(-1)!.body.task;
  assert.deepEqual(sessionsOf(posted.code), [S]);
  // The editor's parse.
  const p = ok(await parseQuery(ALICE, PROGRAM, "item-T")).parse;
  assert.equal(p.errors, null);
  assert.deepEqual(sessionsOf(p.code), [S]);
  // And a save of that parse keeps it.
  const taskId = h.addTask({ lang: "0182", code: JSON.parse(p.code) });
  await core.updateItem({ auth: alice, id: "item-T", taskId });
  doc = await itemDoc("alice", "item-T");
  assert.equal(doc.taskId, taskId);
  assert.equal(doc.respondentSession, S);
});

test("MCP create and update keep one session", async () => {
  h.setLlm(() => fenced(PROGRAM));
  const tools = await import("../../packages/mcp-server/src/tools");
  process.env.GRAFFITICODE_CONSOLE_URL = `${h.consoleOrigin}/api`;
  process.env.GRAFFITICODE_API_URL = h.backendOrigin;
  const ctx = { auth: { type: "firebase", token: userToken("alice"), source: "raw" }, clientKind: "baseline" };
  const c = await tools.handleToolCall(ctx, "create_item", { language: "L0182", description: "Answer the civic priorities survey for me." });
  await h.drainJobs();
  const id = c.item_id;
  assert.equal((await itemDoc("alice", id)).respondentSession, id);
  await tools.handleToolCall(ctx, "update_item", { item_id: id, modification: "Answer it again, differently." });
  await h.drainJobs();
  const doc = await itemDoc("alice", id);
  assert.equal(doc.respondentSession, id);
  assert.deepEqual(sessionsOf(doc.code), [id]);
});

test("an existing item is initialized only where its session is demonstrated", async () => {
  await seed("alice", "item-D", { src: PROGRAM, foldWith: "item-D" });
  h.setLlm(() => fenced(PROGRAM));
  ok(await startGeneration(ALICE, { itemId: "item-D", currentSrc: PROGRAM }));
  await h.drainJobs();
  const doc = await itemDoc("alice", "item-D");
  assert.equal(doc.generationStatus, "ready", doc.generationError);
  assert.equal(doc.respondentSession, "item-D");
});

test("a historical copy's session is never switched: every revision is refused and nothing changes", async () => {
  const { taskId, code } = await seed("alice", "item-H", { src: PROGRAM, foldWith: "item-original" });
  const before = await itemDoc("alice", "item-H");
  h.setLlm(() => fenced(PROGRAM));
  // Generation: refused at reservation, before anything is spent.
  const llmCalls = h.llmRequests.length;
  const e = errorOf(await startGeneration(ALICE, { itemId: "item-H", currentSrc: PROGRAM }));
  assert.match(e.message, /another item's session/);
  await h.drainJobs();
  assert.equal(h.llmRequests.length, llmCalls);
  // The editor's parse reports it.
  const p = ok(await parseQuery(ALICE, PROGRAM, "item-H")).parse;
  assert.equal(p.code, null);
  assert.match(p.errors[0].message, /another item's session/);
  // A save of any program: refused.
  for (const src of [literal("item-H"), literal("item-original")]) {
    const t = h.addTask({ lang: "0182", code: await fold(src) });
    await assert.rejects(core.updateItem({ auth: alice, id: "item-H", taskId: t }), (err: any) => err.reason === "respondent-session-historical-copy");
  }
  // Stored data unchanged, and the item still reads.
  assert.deepEqual(await itemDoc("alice", "item-H"), before);
  assert.equal((await core.getItem({ auth: alice, id: "item-H" })).taskId, taskId);
  assert.deepEqual(sessionsOf((await itemDoc("alice", "item-H")).code), sessionsOf(code));
});

test("a sessionless program never gets a session added", async () => {
  await seed("alice", "item-N", { src: SESSIONLESS });
  const before = await itemDoc("alice", "item-N");
  h.setLlm(() => fenced(PROGRAM));
  assert.match(errorOf(await startGeneration(ALICE, { itemId: "item-N", currentSrc: SESSIONLESS })).message, /no session/);
  const t = h.addTask({ lang: "0182", code: await fold(PROGRAM, "item-N") });
  await assert.rejects(core.updateItem({ auth: alice, id: "item-N", taskId: t }), (err: any) => err.reason === "respondent-session-sessionless");
  assert.deepEqual(await itemDoc("alice", "item-N"), before);
});

test("a saved program must carry the session exactly once; other writes still work", async () => {
  await seed("alice", "item-E", { src: PROGRAM, foldWith: "item-E", respondentSession: "item-E" });
  const before = await itemDoc("alice", "item-E");
  for (const src of [literal("someone-else"), SESSIONLESS, `${PROGRAM.slice(0, -3)} session-id "item-E"]..`]) {
    const t = h.addTask({ lang: "0182", code: await fold(src, "item-E") });
    await assert.rejects(core.updateItem({ auth: alice, id: "item-E", taskId: t }), (err: any) => err.reason === "respondent-session-mismatch");
  }
  assert.deepEqual(await itemDoc("alice", "item-E"), before);
  // A literal equal to the session is the same program.
  const good = h.addTask({ lang: "0182", code: await fold(literal("item-E")) });
  await core.updateItem({ auth: alice, id: "item-E", taskId: good });
  assert.equal((await itemDoc("alice", "item-E")).taskId, good);
  // Metadata edits don't touch the program and aren't checked.
  await core.updateItem({ auth: alice, id: "item-E", name: "renamed", mark: 2 });
  assert.equal((await itemDoc("alice", "item-E")).name, "renamed");
});

test("the commit decides from what its transaction reads: a session established meanwhile refuses the save", async () => {
  // An item with no program yet: a parse plans its own id as its session.
  await h.db.doc("users/alice/items/item-R").set({ id: "item-R", name: "survey", lang: "0182", mark: 1, help: "[]", client: "console", created: 1, updated: 1 });
  const planned = ok(await parseQuery(ALICE, PROGRAM, "item-R")).parse;
  assert.deepEqual(sessionsOf(planned.code), ["item-R"]);
  const t = h.addTask({ lang: "0182", code: JSON.parse(planned.code) });
  // Before the save commits, the item's session is established as another (as a rebinding
  // would): the save, decided again in its transaction, is refused and writes nothing.
  await h.db.doc("users/alice/items/item-R").update({ respondentSession: "S-other" });
  await assert.rejects(core.updateItem({ auth: alice, id: "item-R", taskId: t }), (err: any) => err.reason === "respondent-session-mismatch");
  const doc = await itemDoc("alice", "item-R");
  assert.equal(doc.taskId, undefined);
  assert.equal(doc.respondentSession, "S-other");
  // Two saves racing on a new item: both commit the same session; neither overwrites it.
  await h.db.doc("users/alice/items/item-Q").set({ id: "item-Q", name: "survey", lang: "0182", mark: 1, help: "[]", client: "console", created: 1, updated: 1 });
  const [a, b] = [literal("item-Q"), PROGRAM];
  const ta = h.addTask({ lang: "0182", code: await fold(a) });
  const tb = h.addTask({ lang: "0182", code: await fold(b, "item-Q") });
  const results = await Promise.allSettled([core.updateItem({ auth: alice, id: "item-Q", taskId: ta }), core.updateItem({ auth: alice, id: "item-Q", taskId: tb })]);
  assert.ok(results.some(r => r.status === "fulfilled"));
  const q = await itemDoc("alice", "item-Q");
  assert.equal(q.respondentSession, "item-Q");
  assert.deepEqual(sessionsOf(q.code), ["item-Q"]);
});

test("Copy without its source item is refused; Share makes a fresh copy; a claim with an uncertain item is refused whole", async () => {
  await seed("alice", "item-C", { src: PROGRAM, foldWith: "item-C", respondentSession: "item-C" });
  await h.db.doc("users/bob").set({ name: "bob" });
  // A new item from the same task, not naming its source item (the Copy menu names it:
  // respondent-copy-wiring.test.ts).
  const { taskId } = await seed("alice", "item-C2", { src: PROGRAM, foldWith: "item-C2", respondentSession: "item-C2" });
  await assert.rejects(core.createItem({ auth: alice, lang: "0182", taskId, help: "[]" }), /copied, shared or claimed/);
  // Share: a fresh copy for bob, never the source's session or answers.
  const shared = await core.shareItem({ auth: alice, itemId: "item-C", targetUserId: "bob" });
  assert.equal(shared.success, true, shared.message);
  const copy = (await h.db.doc(`users/bob/items/${shared.newItemId}`).get()).data();
  assert.equal(copy.respondentSession, shared.newItemId);
  assert.deepEqual(sessionsOf(copy.code), [shared.newItemId]);
  // Claim: survey responses are skipped and reported (claim-skip-surveys.test.ts), but an item
  // whose label and task disagree is uncertain, so the whole claim is refused before anything is
  // copied, and the claim page shows the refusal rather than "Nothing to claim".
  const trial = { uid: TRIAL_UID, token: userToken(TRIAL_UID) };
  const live = { freePlan: true, sessionNamespace: "ws-a", expiresAt: Date.now() + 3_600_000 };
  await h.db.doc(`users/${TRIAL_UID}/items/trial-other`).set({ id: "trial-other", name: "x", lang: "0175", mark: 1, help: "[]", client: "mcp", created: 1, updated: 1, ...live });
  await seed(TRIAL_UID, "trial-survey", { src: PROGRAM, foldWith: "trial-survey", extra: live });
  // A survey labelled as another language is found by its task.
  await seed(TRIAL_UID, "trial-disguised", { src: PROGRAM, foldWith: "trial-disguised", extra: { ...live, lang: "0175" } });
  const before = (await h.db.collection(`users/${TRIAL_UID}/items`).get()).docs.map((d: any) => d.data());
  for (const ns of ["ws-a"]) {
    await assert.rejects(core.claimFreePlanSession({ auth: alice, trialAuth: trial, sessionNamespace: ns, sessionUuid: "u-1" }), /language and its program's disagree/);
  }
  assert.equal((await h.db.collection("users/alice/items").get()).docs.filter((d: any) => !["item-C", "item-C2"].includes(d.id)).length, 0);
  assert.deepEqual((await h.db.collection(`users/${TRIAL_UID}/items`).get()).docs.map((d: any) => d.data()), before);
  // Through GraphQL, as the claim page calls it: an error, with the reason's message.
  const { mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token");
  const claimToken = await mintClaimToken({ sessionNamespace: "ws-a", sessionUuid: "u-1" });
  assert.match(errorOf(await h.gql(`mutation($t:String!){ claimFreePlanSession(token:$t){ transferred } }`, { t: claimToken }, ALICE)).message, /language and its program's disagree/);
});

test("flag off: L0182 behaves as today, and a copy never carries the source's session", async () => {
  delete process.env.RESPONDENT_SESSIONS;
  h.setLlm(() => fenced(PROGRAM));
  const r = ok(await startGeneration(ALICE, {}));
  await h.drainJobs();
  const id = r.startCodeGeneration.itemId;
  const doc = await itemDoc("alice", id);
  assert.equal(doc.respondentSession, undefined);
  assert.deepEqual(sessionsOf(doc.code), [id]);
  // A historical copy revises as before (the item's own id folded).
  await seed("alice", "item-H", { src: PROGRAM, foldWith: "item-original" });
  ok(await startGeneration(ALICE, { itemId: "item-H", currentSrc: PROGRAM }));
  await h.drainJobs();
  assert.deepEqual(sessionsOf((await itemDoc("alice", "item-H")).code), ["item-H"]);
  // Share copies, without any respondentSession the source holds.
  await seed("alice", "item-S", { src: PROGRAM, foldWith: "item-S", respondentSession: "item-S" });
  await h.db.doc("users/alice").set({ name: "alice" }, { merge: true });
  await h.db.doc("users/bob").set({ name: "bob" });
  const shared = await core.shareItem({ auth: alice, itemId: "item-S", targetUserId: "bob" });
  assert.equal(shared.success, true, shared.message);
  const copy = await itemDoc("bob", shared.newItemId);
  assert.equal(copy.respondentSession, undefined);
  assert.equal(copy.lang, "0182");
});

test("no client path writes respondentSession", async () => {
  await seed("alice", "item-W", { src: PROGRAM, foldWith: "item-W", respondentSession: "item-W" });
  // The GraphQL schema has no such argument: an attempt is a validation error, and nothing moves.
  const r = await h.gql(`mutation{ updateItem(id:"item-W", name:"x", respondentSession:"S"){ id } }`, {}, ALICE);
  assert.ok(r.body.errors?.length);
  assert.equal((await itemDoc("alice", "item-W")).respondentSession, "item-W");
});

// --- respondent authority, over the emulator -------------------------------

const answer = (session: string) => authority.respondentAuthorityAnswer({ session, findItems: authority.firestoreRespondentRecords(h.db), freePlanUid: TRIAL_UID });

test("respondent authority: the exact contract, from the item whose id is the session", async () => {
  await h.db.doc("users/alice/items/s-user").set({ id: "s-user", lang: "0182" });
  await h.db.doc(`users/${TRIAL_UID}/items/s-ws-a`).set({ id: "s-ws-a", lang: "0182", freePlan: true, sessionNamespace: "ws-a" });
  await h.db.doc(`users/${TRIAL_UID}/items/s-ws-b`).set({ id: "s-ws-b", lang: "0182", freePlan: true, sessionNamespace: "ws-b" });
  assert.deepEqual(await answer("s-user"), { bound: false, principal: { kind: "user", uid: "alice", installation: "graffiticode" } });
  // Workspace isolation: each session answers its own workspace, under the one shared uid.
  assert.deepEqual(await answer("s-ws-a"), { bound: false, principal: { kind: "freePlan", uid: TRIAL_UID, workspace: "ws-a", installation: "graffiticode" } });
  assert.deepEqual(await answer("s-ws-b"), { bound: false, principal: { kind: "freePlan", uid: TRIAL_UID, workspace: "ws-b", installation: "graffiticode" } });
  assert.deepEqual(await answer("nobody"), { unknown: true });
});

test("respondent authority: duplicate holders are ambiguous; archive and expiry keep authority", async () => {
  await h.db.doc("users/alice/items/dup").set({ id: "dup", lang: "0182" });
  await h.db.doc("users/bob/items/dup").set({ id: "dup", lang: "0182" });
  assert.deepEqual(await answer("dup"), { ambiguous: true });
  await h.db.doc("users/alice/items/archived").set({ id: "archived", lang: "0182", mark: 5 });
  assert.deepEqual(await answer("archived"), { bound: false, principal: { kind: "user", uid: "alice", installation: "graffiticode" } });
  await h.db.doc(`users/${TRIAL_UID}/items/expired`).set({ id: "expired", lang: "0182", freePlan: true, sessionNamespace: "ws-a", expiresAt: 1 });
  assert.deepEqual(await answer("expired"), { bound: false, principal: { kind: "freePlan", uid: TRIAL_UID, workspace: "ws-a", installation: "graffiticode" } });
  // A trial item without its workspace: unknown, never a user.
  await h.db.doc(`users/${TRIAL_UID}/items/bare`).set({ id: "bare", lang: "0182" });
  assert.deepEqual(await answer("bare"), { unknown: true });
});

test("the route: off by default, the listed caller only, the exact body", async () => {
  const { OAuth2Client } = await import("google-auth-library");
  const AUD = "urn:graffiticode-app:respondent-authority";
  const API = "api-run@graffiticode.iam.gserviceaccount.com";
  (OAuth2Client.prototype as any).verifyIdToken = async ({ idToken, audience }: any) => {
    const [email, aud] = String(idToken).split("|");
    if (aud !== audience) throw new Error("Wrong recipient");
    return { getPayload: () => ({ iss: "https://accounts.google.com", email, email_verified: true, aud }) };
  };
  const handler = (await import("../../packages/console/src/pages/api/internal/respondent-authority")).default;
  const call = async (body: any, identity?: string) => {
    let status = 0;
    let json: any;
    const res: any = { setHeader() {}, status(s: number) { status = s; return res; }, json(j: any) { json = j; return res; } };
    await handler({ method: "POST", headers: identity ? { "x-caller-identity": identity } : {}, body } as any, res);
    return { status, json };
  };
  await h.db.doc("users/alice/items/s-route").set({ id: "s-route", lang: "0182" });
  delete process.env.RESPONDENT_AUTHORITY_AUDIENCE;
  delete process.env.RESPONDENT_AUTHORITY_CALLERS;
  assert.equal((await call({ session: "s-route" }, `${API}|${AUD}`)).status, 404);
  process.env.RESPONDENT_AUTHORITY_AUDIENCE = AUD;
  process.env.RESPONDENT_AUTHORITY_CALLERS = API;
  try {
    // Without the trial uid the shared account can't be classified: no answers at all.
    const trialUid = process.env.FREE_PLAN_UID;
    delete process.env.FREE_PLAN_UID;
    await h.db.doc(`users/${TRIAL_UID}/items/legacy`).set({ id: "legacy", lang: "0182" });
    try {
      assert.equal((await call({ session: "legacy" }, `${API}|${AUD}`)).status, 404);
    } finally {
      process.env.FREE_PLAN_UID = trialUid;
    }
    assert.deepEqual((await call({ session: "legacy" }, `${API}|${AUD}`)).json, { unknown: true });
    assert.equal((await call({ session: "s-route" })).status, 403);
    assert.equal((await call({ session: "s-route" }, `${API}|urn:other`)).status, 403);
    assert.equal((await call({ session: "s-route" }, `someone@x.iam.gserviceaccount.com|${AUD}`)).status, 403);
    assert.equal((await call({}, `${API}|${AUD}`)).status, 400);
    const r = await call({ session: "s-route" }, `${API}|${AUD}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { bound: false, principal: { kind: "user", uid: "alice", installation: "graffiticode" } });
  } finally {
    delete process.env.RESPONDENT_AUTHORITY_AUDIENCE;
    delete process.env.RESPONDENT_AUTHORITY_CALLERS;
  }
});

// --- review regressions (app#142 at 9ec2acfa) -------------------------------

test("a computed attribute can't supply another session past the check", async () => {
  await seed("alice", "item-V", { src: PROGRAM, foldWith: "item-V", respondentSession: "item-V" });
  const before = await itemDoc("alice", "item-V");
  let parsed = 0;
  for (const src of [
    'survey [id "civic-priorities" session-id "item-V" {sessionId: "other-session"}]..',
    'survey get 1 [session-id "item-V" {sessionId: "other-session"}]..',
    'survey [id "civic-priorities" session-id "item-V" response [choices ["a"] {sessionId: "other-session"}]]..',
  ]) {
    const r = await parseCode({ lang: "0182", src, publicValues: { itemId: "item-V" } });
    if (r.errors) continue; // the parser refused it: nothing to save
    parsed += 1;
    const t = h.addTask({ lang: "0182", code: JSON.parse(r.code) });
    await assert.rejects(core.updateItem({ auth: alice, id: "item-V", taskId: t }), (err: any) => err.reason === "respondent-session-mismatch", src);
    // The editor's parse refuses it too.
    assert.match(ok(await parseQuery(ALICE, src, "item-V")).parse.errors[0].message, /nothing computed/);
  }
  assert.equal(parsed, 3, "every form parses, so each reached the save check");
  assert.deepEqual(await itemDoc("alice", "item-V"), before);
});

test("the task's own language decides: an L0182 task labelled L0175 is neither copied nor saved", async () => {
  const { taskId } = await seed("alice", "item-L", { src: PROGRAM, foldWith: "item-L", respondentSession: "item-L" });
  // Copy, labelled as another language.
  await assert.rejects(core.createItem({ auth: alice, lang: "0175", taskId, help: "[]" }), /copied, shared or claimed/);
  // Saved onto an L0175 item.
  const l175 = h.addTask({ lang: "0175", code: { root: 1, "1": { tag: "STR", elts: ["x"] } } });
  await h.db.doc("users/alice/items/item-P").set({ id: "item-P", name: "p", lang: "0175", mark: 1, help: "[]", client: "console", created: 1, updated: 1, taskId: l175 });
  await assert.rejects(core.updateItem({ auth: alice, id: "item-P", taskId }), (err: any) => err.reason === "respondent-session-language-mismatch");
  assert.equal((await itemDoc("alice", "item-P")).taskId, l175);
  // Shared, labelled as another language.
  await h.db.doc("users/alice/items/item-L").update({ lang: "0175" });
  await h.db.doc("users/alice").set({ name: "alice" }, { merge: true });
  await h.db.doc("users/bob").set({ name: "bob" });
  assert.equal((await core.shareItem({ auth: alice, itemId: "item-L", targetUserId: "bob" })).success, false);
  assert.equal((await h.db.collection("users/bob/items").get()).size, 0);
});

test("cached code never proves a session: the canonical task does, and missing evidence initializes nothing", async () => {
  // The item's cached code says its own id; its canonical task carries another session.
  const { taskId } = await seed("alice", "item-K", { src: PROGRAM, foldWith: "item-original" });
  await h.db.doc("users/alice/items/item-K").update({ code: await fold(PROGRAM, "item-K") });
  const before = await itemDoc("alice", "item-K");
  h.setLlm(() => fenced(PROGRAM));
  assert.match(errorOf(await startGeneration(ALICE, { itemId: "item-K", currentSrc: PROGRAM })).message, /another item's session/);
  const t = h.addTask({ lang: "0182", code: await fold(PROGRAM, "item-K") });
  await assert.rejects(core.updateItem({ auth: alice, id: "item-K", taskId: t }), (err: any) => err.reason === "respondent-session-historical-copy");
  assert.deepEqual(await itemDoc("alice", "item-K"), before);
  assert.equal(before.taskId, taskId);
  // A task the api can't produce: unverified, never initialized.
  await h.db.doc("users/alice/items/item-U").set({ id: "item-U", name: "u", lang: "0182", mark: 1, help: "[]", client: "console", created: 1, updated: 1, taskId: "no-such-task", code: await fold(PROGRAM, "item-U") });
  const t2 = h.addTask({ lang: "0182", code: await fold(PROGRAM, "item-U") });
  await assert.rejects(core.updateItem({ auth: alice, id: "item-U", taskId: t2 }), (err: any) => err.reason === "respondent-session-unverified");
  assert.match(ok(await parseQuery(ALICE, PROGRAM, "item-U")).parse.errors[0].message, /couldn't be checked/);
  const u = await itemDoc("alice", "item-U");
  assert.equal(u.taskId, "no-such-task");
  assert.equal(u.respondentSession, undefined);
});

