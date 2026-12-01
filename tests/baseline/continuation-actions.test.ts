// The explicit L0182 claim and transfer actions (core/src/continuation-actions.ts) through the
// console's GraphQL handlers, against the graffiticode api's REAL continuation routes and store
// from the pinned snapshot (c4-api.ts): the console and the api in separate demo projects on the
// loopback emulator. The console's own service identity is the one c4-api accepts; the caller's
// access token is the one both sides' auth stubs verify.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf, ok } from "./helpers";
import { startC4Api, serviceToken, AUDIENCE, CONSOLE_SA, type C4Api } from "./c4-api";

let h: Harness;
let api: C4Api;
let core: any;
let parseCode: any;
let mintClaimToken: any;
let setIdentityTokenProvider: any;

// Account ids as the console takes them: 40 hex characters.
const ALICE = "a11ce".padEnd(40, "0");
const BOB = "b0b".padEnd(40, "0");
const CAROL = "ca201".padEnd(40, "0");

before(async () => {
  h = await start();
  api = await startC4Api({ freePlanUid: TRIAL_UID });
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/claims")),
    ...(await import("@graffiticode-app/core/continuation-locks")),
    ...(await import("@graffiticode-app/core/continuation-claims")),
    ...(await import("@graffiticode-app/core/continuation-transfers")),
    ...(await import("@graffiticode-app/core/continuation-actions")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
  ({ mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token"));
  ({ setIdentityTokenProvider } = await import("@graffiticode-app/core/act-as"));
});
after(async () => { await api?.stop(); await h?.stop(); });

const HARNESS_IDENTITY = async (audience: string) => `idt|console-run@graffiticode-app.iam.gserviceaccount.com|${audience}`;
beforeEach(async () => {
  await h.resetFirestore();
  await api.reset();
  await api.setBarrier("production", "open");
  for (const uid of [ALICE, BOB, CAROL, TRIAL_UID]) await h.db.doc(`users/${uid}`).set({ uid });
  process.env.RESPONDENT_SESSIONS = "on";
  process.env.CONTINUATION_API_AUDIENCE = AUDIENCE;
  process.env.CONTINUATION_API_URL = api.origin;
  // This service's identity, as the api's caller list knows it.
  setIdentityTokenProvider(async (audience: string) => serviceToken(CONSOLE_SA, audience));
});
afterEach(() => {
  for (const k of ["RESPONDENT_SESSIONS", "CONTINUATION_API_AUDIENCE", "CONTINUATION_API_URL"]) delete process.env[k];
  setIdentityTokenProvider(HARNESS_IDENTITY);
});

// --- fixtures -----------------------------------------------------------------

const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["parks"]]]..';
const fold = async (itemId: string) => {
  const r = await parseCode({ lang: "0182", src: PROGRAM, publicValues: { itemId } });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const ref = (uid: string, id: string) => h.db.doc(`users/${uid}/items/${id}`);
const itemDoc = async (uid: string, id: string) => (await ref(uid, id).get()).data() ?? null;
const itemsOf = async (uid: string) => (await h.db.collection(`users/${uid}/items`).get()).docs.map((d: any) => d.data());
const visibleItemsOf = async (uid: string) => (await itemsOf(uid)).filter((i: any) => !core.isHiddenDestination(i));

const trialItem = async (id: string, { workspace = "ws-a", lang = "0182" } = {}) => {
  const code = lang === "0182" ? await fold(id) : { root: 1, "1": { tag: "PROG", elts: [] } };
  const doc: Record<string, unknown> = {
    id, name: id, lang, mark: 1, help: "[]", isPublic: false, client: "mcp", upstreamLangs: [], created: 1, updated: 1,
    taskId: h.addTask({ lang, code }), code, freePlan: true, sessionNamespace: workspace, expiresAt: Date.now() + 3_600_000,
  };
  if (lang === "0182") doc.respondentSession = id;
  await ref(TRIAL_UID, id).set(doc);
};
const userItem = async (uid: string, id: string, { lang = "0182" } = {}) => {
  const code = lang === "0182" ? await fold(id) : { root: 1, "1": { tag: "PROG", elts: [] } };
  const doc: Record<string, unknown> = { id, name: id, lang, mark: 1, help: "[]", isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1, taskId: h.addTask({ lang, code }), code };
  if (lang === "0182") doc.respondentSession = id;
  await ref(uid, id).set(doc);
};

const as = (uid: string) => ({ token: userToken(uid) });
const ACTION = "3b1f6a0e-7c2d-4e4b-9a51-0d6f2c8e1a77";
const claimLink = (workspace = "ws-a") => mintClaimToken({ sessionNamespace: workspace, sessionUuid: "uuid-1" });
const ITEM = "itemId outcome reason destination lastError";
const claim = async (by: string, { actionId = ACTION, token }: { actionId?: string; token?: string } = {}) => h.gql(`mutation($t:String!,$a:String!){
  claimSurveyResponses(token:$t,actionId:$a){ status reason error actionId scope note workspace items { ${ITEM} } }
}`, { t: token ?? await claimLink(), a: actionId }, as(by));
const transfer = (by: string, itemId: string, recipientId: string, actionId = ACTION) => h.gql(`mutation($i:String!,$r:String!,$a:String!){
  transferSurveyResponse(itemId:$i,recipientId:$r,actionId:$a){ status reason error actionId item { ${ITEM} } }
}`, { i: itemId, r: recipientId, a: actionId }, as(by));

// --- off by default -------------------------------------------------------------

test("off by default: without the flag, or without a continuation client, nothing is registered", async () => {
  await trialItem("item-a");
  await userItem(ALICE, "item-x");
  delete process.env.RESPONDENT_SESSIONS;
  assert.deepEqual(ok(await claim(BOB)).claimSurveyResponses, { status: "refused", reason: "respondent-sessions-off", error: null, actionId: null, scope: null, note: null, workspace: null, items: null });
  assert.equal(ok(await transfer(ALICE, "item-x", BOB)).transferSurveyResponse.reason, "respondent-sessions-off");
  process.env.RESPONDENT_SESSIONS = "on";
  delete process.env.CONTINUATION_API_AUDIENCE;
  assert.equal(ok(await claim(BOB)).claimSurveyResponses.reason, "continuations-unavailable");
  assert.equal(ok(await transfer(ALICE, "item-x", BOB)).transferSurveyResponse.reason, "continuations-unavailable");
  assert.equal((await h.db.collection("continuation-claims").get()).size, 0);
  assert.equal((await h.db.collection("continuation-transfers").get()).size, 0);
  assert.equal((await itemDoc(TRIAL_UID, "item-a")).continuation, undefined);
});

// --- claim ------------------------------------------------------------------------

test("claim: the workspace's survey responses are continued to the caller; its other items aren't, and a retry answers the same", async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  await trialItem("item-p", { lang: "0175" });
  await trialItem("item-w", { workspace: "ws-b" });
  const out = ok(await claim(BOB)).claimSurveyResponses;
  assert.equal(out.status, "complete", JSON.stringify(out));
  assert.equal(out.actionId, ACTION);
  assert.equal(out.scope, "l0182-responses");
  assert.match(out.note, /other items are not claimed/);
  assert.equal(out.workspace, "ws-a");
  assert.deepEqual(out.items.map((i: any) => [i.itemId, i.outcome]), [["item-a", "completed"], ["item-b", "completed"]]);
  const mine = await visibleItemsOf(BOB);
  assert.deepEqual(mine.map((i: any) => i.continuedFrom?.item).sort(), ["item-a", "item-b"]);
  for (const id of ["item-a", "item-b"]) assert.equal((await itemDoc(TRIAL_UID, id)).continuation.state, "read-only");
  for (const id of ["item-p", "item-w"]) assert.equal((await itemDoc(TRIAL_UID, id)).continuation, undefined);
  // The registration is under the caller's scope, and holds no credential.
  const { parent } = await core.readClaim(core.scopedActionId(BOB, ACTION));
  assert.ok(!JSON.stringify(parent).includes(userToken(BOB)));
  assert.deepEqual(ok(await claim(BOB)).claimSurveyResponses, out);
});

test("claim: the caller's credentials and the link are verified; a free-plan session, a bad link or a bad action id is refused", async () => {
  await trialItem("item-a");
  assert.match(errorOf(await h.gql(`mutation($t:String!,$a:String!){ claimSurveyResponses(token:$t,actionId:$a){ status } }`, { t: await claimLink(), a: ACTION }, null)).message, /Authentication required/);
  assert.match(errorOf(await h.gql(`mutation($t:String!,$a:String!){ claimSurveyResponses(token:$t,actionId:$a){ status } }`, { t: await claimLink(), a: ACTION }, { freePlan: "baseline-free-plan-key" })).message, /real account/);
  assert.equal(ok(await claim(BOB, { token: "not-a-claim-link" })).claimSurveyResponses.reason, "claim-link-invalid");
  for (const actionId of ["short", "has spaces in it, 1234567", "x".repeat(129)]) {
    assert.equal(ok(await claim(BOB, { actionId })).claimSurveyResponses.reason, "action-id-invalid", actionId);
  }
  assert.equal((await h.db.collection("continuation-claims").get()).size, 0);
});

test("claim: action ids are scoped to the caller, so another user's same id is their own action and can't block this one", async () => {
  await trialItem("item-a");
  // Carol claims first with the same frontend id: her own registration.
  const carol = ok(await claim(CAROL)).claimSurveyResponses;
  assert.equal(carol.status, "complete");
  const bob = ok(await claim(BOB)).claimSurveyResponses;
  // Not claim-mismatch: bob's own action, which finds item-a already continued to carol.
  assert.notEqual(bob.reason, "claim-mismatch");
  assert.notEqual(bob.items[0].outcome, "completed");
  assert.ok(await core.readClaim(core.scopedActionId(CAROL, ACTION)));
  assert.ok(await core.readClaim(core.scopedActionId(BOB, ACTION)));
  assert.equal((await visibleItemsOf(BOB)).length, 0);
  // Within one caller, the id stays bound to its workspace.
  assert.equal(ok(await claim(CAROL, { token: await claimLink("ws-b") })).claimSurveyResponses.reason, "claim-mismatch");
});

test("the ordinary claim copies the ordinary items and skips the survey responses, which this action then continues", async () => {
  await trialItem("item-a");
  await trialItem("item-p", { lang: "0175" });
  const before = (await h.db.doc(`users/${TRIAL_UID}/items/item-a`).get()).data();
  const ordinary = ok(await h.gql(`mutation($t:String!){ claimFreePlanSession(token:$t){ transferred skipped { sourceId reason } } }`, { t: await claimLink() }, as(BOB))).claimFreePlanSession;
  assert.equal(ordinary.transferred, 1);
  assert.deepEqual(ordinary.skipped, [{ sourceId: "item-a", reason: "survey-response" }]);
  assert.deepEqual((await itemsOf(BOB)).map((i: any) => i.lang), ["0175"]);
  assert.deepEqual((await h.db.doc(`users/${TRIAL_UID}/items/item-a`).get()).data(), before);
  // The same link's proof then continues the survey response through its own action.
  const out = ok(await claim(BOB)).claimSurveyResponses;
  assert.equal(out.status, "complete", JSON.stringify(out));
  assert.deepEqual((await visibleItemsOf(BOB)).map((i: any) => i.continuedFrom?.item ?? i.lang).sort(), ["0175", "item-a"]);
});

// --- transfer -----------------------------------------------------------------------

test("transfer: the caller's survey response is continued to the recipient once; a retry answers the same", async () => {
  await userItem(ALICE, "item-x");
  const out = ok(await transfer(ALICE, "item-x", BOB)).transferSurveyResponse;
  assert.equal(out.status, "complete", JSON.stringify(out));
  assert.equal(out.actionId, ACTION);
  assert.equal(out.item.outcome, "completed");
  const mine = await visibleItemsOf(BOB);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].id, out.item.destination);
  assert.equal(mine[0].respondentSession, "item-x");
  assert.equal((await itemDoc(ALICE, "item-x")).continuation.state, "read-only");
  assert.deepEqual(ok(await transfer(ALICE, "item-x", BOB)).transferSurveyResponse, out);
  // The same id, another recipient: the action is bound to its first request.
  assert.equal(ok(await transfer(ALICE, "item-x", CAROL)).transferSurveyResponse.reason, "transfer-mismatch");
  assert.equal((await visibleItemsOf(CAROL)).length, 0);
});

test("transfer: refused for a malformed or system recipient, a free-plan session, an ordinary item, another user's item", async () => {
  await userItem(ALICE, "item-x");
  await userItem(ALICE, "item-o", { lang: "0175" });
  await userItem(CAROL, "item-c");
  assert.match(errorOf(await transfer(ALICE, "item-x", "bob")).message, /40 hexadecimal/);
  assert.match(errorOf(await h.gql(`mutation($i:String!,$r:String!,$a:String!){ transferSurveyResponse(itemId:$i,recipientId:$r,actionId:$a){ status } }`, { i: "item-x", r: BOB, a: ACTION }, { freePlan: "baseline-free-plan-key" })).message, /full account/);
  assert.equal(ok(await transfer(ALICE, "item-o", BOB, "action-ordinary-0001")).transferSurveyResponse.reason, "transfer-not-applicable");
  assert.equal(ok(await transfer(ALICE, "item-c", BOB, "action-not-mine-0001")).transferSurveyResponse.reason, "unknown-item");
  assert.equal(ok(await transfer(ALICE, "item-x", ALICE, "action-to-self-0001")).transferSurveyResponse.reason, "transfer-request-invalid");
  assert.equal((await visibleItemsOf(BOB)).length, 0);
  assert.equal((await itemDoc(ALICE, "item-x")).continuation, undefined);
  assert.equal((await itemDoc(CAROL, "item-c")).continuation, undefined);
});

test("a claimed response can be transferred on by its new holder; each action keeps its own record", async () => {
  await trialItem("item-a");
  const claimed = ok(await claim(BOB)).claimSurveyResponses;
  const D = claimed.items[0].destination;
  // Bob reads it (its task is posted under him), then transfers it to carol.
  assert.ok((await core.getItem({ auth: { uid: BOB, token: userToken(BOB) }, id: D })).taskId);
  const moved = ok(await transfer(BOB, D, CAROL, "action-onward-00001")).transferSurveyResponse;
  assert.equal(moved.status, "complete", JSON.stringify(moved));
  const carols = await visibleItemsOf(CAROL);
  assert.equal(carols.length, 1);
  assert.equal(carols[0].respondentSession, "item-a");
  assert.deepEqual(ok(await claim(BOB)).claimSurveyResponses, claimed);
});

// --- review regressions (a393d1f5) ---------------------------------------------------

// Without the free-plan api key, the trial account's credential can't be had.
const withoutFreePlanKey = async (fn: () => Promise<void>) => {
  const key = process.env.FREE_PLAN_API_KEY;
  delete process.env.FREE_PLAN_API_KEY;
  try { await fn(); } finally { process.env.FREE_PLAN_API_KEY = key; }
};

test("a transfer needs no free-plan credential: it completes without the free-plan api key", async () => {
  await userItem(ALICE, "item-x");
  await withoutFreePlanKey(async () => {
    const out = ok(await transfer(ALICE, "item-x", BOB)).transferSurveyResponse;
    assert.equal(out.status, "complete", JSON.stringify(out));
    assert.equal((await visibleItemsOf(BOB)).length, 1);
  });
});

test("disabled actions refuse on their local gates first, without the free-plan api key", async () => {
  await trialItem("item-a");
  await userItem(ALICE, "item-x");
  await withoutFreePlanKey(async () => {
    delete process.env.RESPONDENT_SESSIONS;
    assert.equal(ok(await claim(BOB)).claimSurveyResponses.reason, "respondent-sessions-off");
    assert.equal(ok(await transfer(ALICE, "item-x", BOB)).transferSurveyResponse.reason, "respondent-sessions-off");
    process.env.RESPONDENT_SESSIONS = "on";
    delete process.env.CONTINUATION_API_AUDIENCE;
    assert.equal(ok(await claim(BOB)).claimSurveyResponses.reason, "continuations-unavailable");
    assert.equal(ok(await transfer(ALICE, "item-x", BOB)).transferSurveyResponse.reason, "continuations-unavailable");
  });
});
