// Parent claim orchestration (core/src/continuation-claims.ts) against the graffiticode api's
// REAL continuation routes and store from the pinned snapshot (c4-api.ts), the api and the
// console in separate demo projects on the loopback emulator. Only Google's ID-token verifier
// and the auth service's token check are stubbed.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { startC4Api, accessToken, serviceToken, AUDIENCE, CONSOLE_SA, RECOVERY_SA, type C4Api } from "./c4-api";

let h: Harness;
let api: C4Api;
let core: any;
let parseCode: any;
let mintSessionToken: any;

before(async () => {
  h = await start();
  api = await startC4Api({ freePlanUid: TRIAL_UID });
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/respondent-session")),
    ...(await import("@graffiticode-app/core/continuation-client")),
    ...(await import("@graffiticode-app/core/continuation-driver")),
    ...(await import("@graffiticode-app/core/continuation-recovery")),
    ...(await import("@graffiticode-app/core/continuation-locks")),
    ...(await import("@graffiticode-app/core/continuation-claims")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
  ({ mintSessionToken } = await import("@graffiticode-app/core/lib/free-plan-session-token"));
});
after(async () => { await api?.stop(); await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore(); await seedRecipients();
  await api.reset();
  await api.setBarrier("production", "open");
  process.env.RESPONDENT_SESSIONS = "on";
  process.env.FREE_PLAN_NAMESPACE_SALT = "baseline-salt";
});
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

// --- fixtures -----------------------------------------------------------------

const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["parks"]]]..';
const SESSIONLESS = 'survey [id "civic-priorities" response [choices ["parks"]]]..';
const fold = async (itemId: string, src = PROGRAM) => {
  const r = await parseCode({ lang: "0182", src, publicValues: { itemId } });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const ref = (uid: string, id: string) => h.db.doc(`users/${uid}/items/${id}`);
const itemDoc = async (uid: string, id: string) => (await ref(uid, id).get()).data() ?? null;
const itemsOf = async (uid: string) => (await h.db.collection(`users/${uid}/items`).get()).docs.map((d: any) => d.data());
const HOUR = 3_600_000;

// A trial item in a workspace.
const trialItem = async (id: string, { workspace = "ws-a", lang = "0182", session = id as string | null, src = PROGRAM, foldWith = id, expiresAt = Date.now() + HOUR } = {}) => {
  const code = lang === "0182" ? await fold(foldWith, src) : { root: 1 };
  const doc: Record<string, unknown> = {
    id, name: id, lang, mark: 1, help: "[]", isPublic: false, client: "mcp", upstreamLangs: [], created: 1, updated: 1,
    taskId: h.addTask({ lang, code }), code, freePlan: true, sessionNamespace: workspace, expiresAt,
  };
  if (session !== null) doc.respondentSession = session;
  await ref(TRIAL_UID, id).set(doc);
};
// Workspace A: two continuable responses, a historical copy, a sessionless one, an ordinary
// item, an expired response; and a response in workspace B.
const seedWorkspace = async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  await trialItem("item-h", { session: "item-elsewhere", foldWith: "item-elsewhere" });
  await trialItem("item-n", { session: null, src: SESSIONLESS });
  await trialItem("item-p", { lang: "0175" });
  await trialItem("item-e", { expiresAt: Date.now() - 1 });
  await trialItem("item-w", { workspace: "ws-b" });
};

const client = () => core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(CONSOLE_SA, a) });
const readTask = (taskId: string) => core.taskHead(taskId, { uid: TRIAL_UID, token: "free-plan" });
const credentialFor = (workspace: string, uuid = "uuid-1") => mintSessionToken({ sessionNamespace: workspace, sessionUuid: uuid });
const claim = async (actionId: string, { by = "bob", workspace = "ws-a", token = accessToken(by), credential, hooks = {}, reader = readTask, c = client() }: any = {}) => core.claimResponses({
  client: c, actionId, freePlanUid: TRIAL_UID, readTask: reader, hooks,
  respondent: { uid: by, accessToken: token, workspace, workspaceCredential: credential ?? await credentialFor(workspace) },
});
const opOf = (actionId: string, itemId: string) => core.childOpId(actionId, { uid: TRIAL_UID, itemId });
const status = async (opId: string) => {
  try { return await api.store.status({ opId }); } catch (e: any) { if (e.code === "unknown-operation") return null; throw e; }
};
const byItem = (result: any) => Object.fromEntries(result.items.map((i: any) => [i.itemId, i]));
class Crash extends Error {}

// Every continuable source continued exactly once, to bob.
const assertContinued = async (actionId: string, ids: string[]) => {
  const bobItems = await itemsOf("bob");
  for (const id of ids) {
    const st = await status(opOf(actionId, id));
    assert.deepEqual([st.operation.state, st.settlement.settled], ["completed", true], id);
    const mine = bobItems.filter((i: any) => i.continuedFrom?.item === id);
    assert.equal(mine.length, 1, `${id}: one destination`);
    assert.equal(mine[0].respondentSession, id);
    assert.equal((await itemDoc(TRIAL_UID, id)).continuation.state, "read-only");
  }
};

// --- the claim ---------------------------------------------------------------------

test("a claim continues each L0182 response once, refuses the unsupported ones, and says it is L0182-only", async () => {
  await seedWorkspace();
  const first = await claim("action-1");
  assert.equal(first.status, "complete");
  assert.equal(first.scope, "l0182-responses");
  assert.match(first.note, /Only this workspace's survey responses/);
  assert.equal(first.workspace, "ws-a");
  assert.deepEqual(first.destination, { kind: "user", uid: "bob", installation: "graffiticode" });
  const items = byItem(first);
  assert.deepEqual(Object.keys(items).sort(), ["item-a", "item-b", "item-h", "item-n"]);
  assert.equal(items["item-a"].outcome, "completed");
  assert.equal(items["item-b"].outcome, "completed");
  assert.deepEqual([items["item-h"].outcome, items["item-h"].reason], ["refused", "not-session-source"]);
  assert.deepEqual([items["item-n"].outcome, items["item-n"].reason], ["refused", "not-session-source"]);
  await assertContinued("action-1", ["item-a", "item-b"]);
  // Nothing at all for the refused, the ordinary, the expired and the other workspace's.
  for (const id of ["item-h", "item-n"]) assert.equal(await status(opOf("action-1", id)), null);
  for (const id of ["item-h", "item-n", "item-p", "item-e"]) assert.equal((await itemDoc(TRIAL_UID, id)).continuation, undefined);
  assert.equal((await itemDoc(TRIAL_UID, "item-n")).respondentSession, undefined);
  assert.equal((await itemDoc(TRIAL_UID, "item-h")).respondentSession, "item-elsewhere");
  assert.equal((await itemDoc(TRIAL_UID, "item-w")).continuation, undefined);
  assert.equal((await itemsOf("bob")).length, 2);
  // The registration holds no credential, and child ids follow from the parent and the item.
  const { parent, children } = await core.readClaim("action-1");
  const stored = JSON.stringify(parent);
  assert.ok(!stored.includes(accessToken("bob")) && !stored.includes(await credentialFor("ws-a")));
  assert.deepEqual(parent.sources.map((s: any) => s.opId), ["item-a", "item-b", "item-h", "item-n"].map(id => opOf("action-1", id)));
  assert.deepEqual(children.map((c: any) => c.outcome), ["completed", "completed", "refused", "refused"]);
  // A retry answers from the records and writes nothing.
  const times = async () => (await h.db.collectionGroup("children").get()).docs.map((d: any) => d.updateTime.toMillis()).sort();
  const before = await times();
  const again = await claim("action-1");
  assert.deepEqual(again, first);
  assert.deepEqual(await times(), before);
});

test("a crash at any point resumes to the same single result", async () => {
  const points: Array<[string, string | null]> = [["registered", null], ["C0", "item-b"], ["C1", "item-b"], ["C3a", "item-b"], ["C5", "item-a"], ["settled", "item-b"]];
  for (const [step, item] of points) {
    await h.resetFirestore(); await seedRecipients();
    await api.reset();
    await api.setBarrier("production", "open");
    await trialItem("item-a");
    await trialItem("item-b");
    const actionId = `action-crash-${step}`;
    const hooks = item === null
      ? { registered: () => { throw new Crash(step); } }
      : { after: (s: string, opId: string) => { if (s === step && opId === opOf(actionId, item)) throw new Crash(step); } };
    await assert.rejects(claim(actionId, { hooks }), Crash, step);
    const out = await claim(actionId);
    assert.equal(out.status, "complete", step);
    await assertContinued(actionId, ["item-a", "item-b"]);
    assert.equal((await itemsOf("bob")).length, 2, step);
  }
});

test("concurrent retries of one action continue each source once", async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  const results = await Promise.allSettled([claim("action-c"), claim("action-c"), claim("action-c")]);
  // Whatever lost a race on a step (a temporary conflict) is finished by one more retry.
  const final = await claim("action-c");
  assert.equal(final.status, "complete", JSON.stringify(final));
  await assertContinued("action-c", ["item-a", "item-b"]);
  assert.equal((await itemsOf("bob")).length, 2);
  for (const r of results) if (r.status === "fulfilled") assert.deepEqual(r.value.items.map((i: any) => i.opId), final.items.map((i: any) => i.opId));
});

test("renewed credentials resume the same claim; another respondent or workspace is claim-mismatch", async () => {
  await trialItem("item-a");
  await trialItem("item-w", { workspace: "ws-b" });
  // The auth service is unavailable: registered, and every child pending.
  const first = await claim("action-r", { token: "auth-unavailable" });
  assert.equal(first.status, "incomplete");
  assert.deepEqual(first.items.map((i: any) => [i.outcome, i.lastError]), [["pending", "respondent-credential-unavailable"]]);
  const registered = (await core.readClaim("action-r")).parent;
  // A fresh access token and a freshly minted workspace credential: the same claim.
  const renewed = await claim("action-r", { token: accessToken("bob"), credential: await credentialFor("ws-a", "uuid-2") });
  assert.equal(renewed.status, "complete");
  assert.deepEqual((await core.readClaim("action-r")).parent, registered);
  await assertContinued("action-r", ["item-a"]);
  // The same id for another respondent, or another workspace: refused, nothing done.
  assert.deepEqual(await claim("action-r", { by: "carol" }), { status: "refused", reason: "claim-mismatch" });
  assert.deepEqual(await claim("action-r", { workspace: "ws-b" }), { status: "refused", reason: "claim-mismatch" });
  assert.equal((await itemsOf("carol")).length, 0);
  assert.equal((await itemDoc(TRIAL_UID, "item-w")).continuation, undefined);
  // Unattested or trial-account claims never register.
  assert.deepEqual(await claim("action-u", { credential: "8f1c2d3e-0000-4000-8000-000000000000" }), { status: "refused", reason: "claim-workspace-unattested" });
  assert.deepEqual(await claim("action-u", { by: TRIAL_UID }), { status: "refused", reason: "claim-needs-user" });
  assert.equal(await core.readClaim("action-u"), null);
});

test("mixed results: completed, refused and pending together; a retry finishes the pending one", async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  await trialItem("item-h", { session: "item-elsewhere", foldWith: "item-elsewhere" });
  const bTask = (await itemDoc(TRIAL_UID, "item-b")).taskId;
  // Readable at registration, unreadable when item-b's child reads its evidence.
  let registered = false;
  const flaky = (taskId: string) => (registered && taskId === bTask ? Promise.reject(new Error("api unavailable")) : readTask(taskId));
  const first = await claim("action-m", { reader: flaky, hooks: { registered: () => { registered = true; } } });
  assert.equal(first.status, "incomplete");
  const items = byItem(first);
  assert.deepEqual([items["item-a"].outcome, items["item-b"].outcome, items["item-h"].outcome], ["completed", "pending", "refused"]);
  assert.equal(items["item-b"].lastError, "continuation-evidence-unavailable");
  assert.equal((await status(opOf("action-m", "item-b"))).operation.state, "registered");
  const second = await claim("action-m");
  assert.equal(second.status, "complete");
  assert.equal(byItem(second)["item-b"].outcome, "completed");
  await assertContinued("action-m", ["item-a", "item-b"]);
});

test("the source list and each source's input are frozen at registration: later items aren't claimed, a changed source is refused cleanly", async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  const registered = async () => {
    // After registration: a new response joins the workspace, and item-b is revised.
    await trialItem("item-late");
    const revised = h.addTask({ lang: "0182", code: await fold("item-b", 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["libraries"]]]..') });
    await ref(TRIAL_UID, "item-b").update({ taskId: revised, contentRevision: 1 });
  };
  const out = await claim("action-f", { hooks: { registered } });
  const items = byItem(out);
  assert.deepEqual(Object.keys(items).sort(), ["item-a", "item-b"]);
  assert.equal(items["item-a"].outcome, "completed");
  assert.deepEqual([items["item-b"].outcome, items["item-b"].reason], ["refused", "source-changed"]);
  // The refused child's operation was finished before its refusal was recorded.
  const st = await status(opOf("action-f", "item-b"));
  assert.deepEqual([st.operation.state, st.settlement.settled, st.settlement.outcome], ["cancelled", true, "cancelled"]);
  assert.equal((await itemDoc(TRIAL_UID, "item-b")).continuation, undefined);
  assert.equal((await itemDoc(TRIAL_UID, "item-late")).continuation, undefined);
  // A retry doesn't pick up the late item or revisit the refusal.
  assert.deepEqual(await claim("action-f"), out);
});

test("a child registered before a permanent refusal is cancelled, cleaned up and settled before the refusal is recorded", async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  // Another holder of item-b's id: C1 can't prove the source's holder.
  await ref("mallory", "item-b").set({ id: "item-b", lang: "0182" });
  let settledAtRecord: boolean | null = null;
  const out = await claim("action-p");
  const items = byItem(out);
  assert.deepEqual([items["item-b"].outcome, items["item-b"].reason], ["refused", "item-ambiguous"]);
  const st = await status(opOf("action-p", "item-b"));
  settledAtRecord = st.settlement.settled;
  assert.deepEqual([st.operation.state, settledAtRecord], ["cancelled", true]);
  assert.equal((await itemDoc(TRIAL_UID, "item-b")).continuation, undefined);
  assert.equal(items["item-a"].outcome, "completed");
});

test("recovery finishes a child on its own; the claim records it, and the outcome survives a later transfer", async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  const crash = { after: (s: string, opId: string) => { if (s === "C3a" && opId === opOf("action-x", "item-a")) throw new Crash(s); } };
  await assert.rejects(claim("action-x", { hooks: crash }), Crash);
  // The recovery runner, on its own, rolls item-a's child forward and settles it.
  const recovery = core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(RECOVERY_SA, a) });
  const pass = await core.runRecoveryPass({ recoveryClient: recovery, consoleClient: client(), now: () => Date.now() + 16 * 60_000 });
  assert.equal(pass.operations.find((o: any) => o.opId === opOf("action-x", "item-a")).result, "settled");
  const out = await claim("action-x");
  assert.equal(out.status, "complete");
  await assertContinued("action-x", ["item-a", "item-b"]);
  const D = byItem(out)["item-a"].destination;
  // Bob transfers item-a's destination on; the claim's record doesn't change.
  assert.ok((await core.getItem({ auth: { uid: "bob", token: userToken("bob") }, id: D })).taskId);
  const moved = await core.runContinuation({
    client: client(), opId: "op-later", source: { uid: "bob", itemId: D }, action: { kind: "transfer", recipient: { kind: "user", uid: "carol", installation: "graffiticode" } },
    respondent: { uid: "bob", accessToken: accessToken("bob") }, freePlanUid: TRIAL_UID, readTask: (t: string) => core.taskHead(t, { uid: "bob", token: userToken("bob") }),
  });
  assert.equal(moved.outcome, "completed");
  assert.deepEqual(await claim("action-x"), out);
  assert.deepEqual((await core.readClaim("action-x")).children.find((c: any) => c.itemId === "item-a").destination, D);
});

test("off with the flag off: nothing registered", async () => {
  await trialItem("item-a");
  delete process.env.RESPONDENT_SESSIONS;
  assert.deepEqual(await claim("action-off"), { status: "refused", reason: "respondent-sessions-off" });
  assert.equal(await core.readClaim("action-off"), null);
});

test("an operation this request isn't admitted to is never cancelled or adopted: recovery handles it", async () => {
  await trialItem("item-a");
  const crash = { after: (s: string, opId: string) => { if (s === "C1" && opId === opOf("action-o", "item-a")) throw new Crash(s); } };
  await assert.rejects(claim("action-o", { hooks: crash }), Crash);
  // The recorded input no longer matches what C0 registered (a damaged registration record).
  const pref = h.db.doc(`continuation-claims/${core.sha256("action-o")}`);
  const parent = (await pref.get()).data();
  parent.sources[0].sourceVersion = 99;
  await pref.set(parent);
  const out = await claim("action-o");
  const a = byItem(out)["item-a"];
  assert.deepEqual([a.outcome, a.reason], ["refused", "operation-mismatch"]);
  // Unproven as this request's: left exactly as it was.
  assert.equal((await status(opOf("action-o", "item-a"))).operation.state, "registered");
  assert.equal((await itemDoc(TRIAL_UID, "item-a")).continuation.state, "continuing");
  // The recovery runner finishes it on its own terms.
  const recovery = core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: async (x: string) => serviceToken(RECOVERY_SA, x) });
  await core.runRecoveryPass({ recoveryClient: recovery, consoleClient: client(), now: () => Date.now() + 16 * 60_000 });
  const st = await status(opOf("action-o", "item-a"));
  assert.deepEqual([st.operation.state, st.settlement.settled], ["cancelled", true]);
  assert.equal((await itemDoc(TRIAL_UID, "item-a")).continuation, undefined);
});

// --- review regressions (2f7b4f26) ---------------------------------------------------------

// Carol, attested for the same workspace, holds an operation under bob's child opId.
const carolsOperation = async (actionId: string, crashAfter?: string) => core.runContinuation({
  client: client(), opId: opOf(actionId, "item-a"), source: { uid: TRIAL_UID, itemId: "item-a" }, action: { kind: "claim", claimId: "carols-claim" },
  respondent: { uid: "carol", accessToken: accessToken("carol"), workspace: "ws-a", workspaceCredential: await credentialFor("ws-a") },
  freePlanUid: TRIAL_UID, readTask, hooks: { after: (s: string) => { if (s === crashAfter) throw new Crash(s); } },
});

test("another claimant's operation under the child's opId, before C4: never cancelled", async () => {
  await trialItem("item-a");
  await assert.rejects(carolsOperation("action-k1", "C1"), Crash);
  const out = await claim("action-k1");
  assert.deepEqual([byItem(out)["item-a"].outcome, byItem(out)["item-a"].reason], ["refused", "operation-mismatch"]);
  const st = await status(opOf("action-k1", "item-a"));
  assert.deepEqual([st.operation.state, st.settlement.settled], ["registered", false]);
  assert.equal((await itemDoc(TRIAL_UID, "item-a")).continuation.state, "continuing");
});

test("another claimant's operation under the child's opId, after C4: never adopted as this claim's success", async () => {
  await trialItem("item-a");
  // Carol's continuation passed C4 and stopped there: completed in the api, unsettled.
  await assert.rejects(carolsOperation("action-k2", "C4"), Crash);
  const out = await claim("action-k2");
  const a = byItem(out)["item-a"];
  assert.deepEqual([a.outcome, a.reason, a.destination], ["refused", "operation-mismatch", undefined]);
  assert.equal((await itemsOf("bob")).length, 0);
  // Not rolled forward or settled by bob's claim: left for carol's retry or recovery.
  const st = await status(opOf("action-k2", "item-a"));
  assert.deepEqual([st.operation.state, st.settlement.settled], ["completed", false]);
  assert.equal((await itemsOf("carol"))[0].continuation.state, "finalizing");
});

test("selection follows the canonical task, not the label: a relabelled response is listed and refused, never silently left out", async () => {
  await trialItem("item-a");
  await trialItem("item-r");
  await ref(TRIAL_UID, "item-r").update({ lang: "0175" }); // an ordinary metadata edit
  // And an ordinary item whose label says L0182 is left out.
  await trialItem("item-p", { lang: "0175" });
  await ref(TRIAL_UID, "item-p").update({ lang: "0182" });
  const out = await claim("action-l");
  assert.deepEqual(Object.keys(byItem(out)).sort(), ["item-a", "item-r"]);
  assert.equal(byItem(out)["item-a"].outcome, "completed");
  // Its label disagrees with its task: refused before anything is registered, as the
  // foundation refuses writes to it.
  assert.deepEqual([byItem(out)["item-r"].outcome, byItem(out)["item-r"].reason], ["refused", "language-mismatch"]);
  assert.equal(await status(opOf("action-l", "item-r")), null);
  assert.equal((await core.readClaim("action-l")).parent.sources.find((s: any) => s.itemId === "item-r").lang, "0182");
});

test("a program that doesn't carry its recorded session is refused at registration, before C0", async () => {
  // A sessionless program with a stale session field.
  await trialItem("item-s", { src: SESSIONLESS });
  assert.equal((await itemDoc(TRIAL_UID, "item-s")).respondentSession, "item-s");
  const out = await claim("action-s");
  assert.deepEqual([byItem(out)["item-s"].outcome, byItem(out)["item-s"].reason], ["refused", "not-session-source"]);
  assert.equal(await status(opOf("action-s", "item-s")), null);
  assert.equal((await core.readClaim("action-s")).parent.sources[0].refusal, "not-session-source");
});

test("evidence that can't be read at registration leaves the claim pending and unregistered", async () => {
  await trialItem("item-a");
  const out = await claim("action-ev", { reader: () => Promise.reject(new Error("api unavailable")) });
  assert.deepEqual(out, { status: "pending", reason: "evidence-unavailable" });
  assert.equal(await core.readClaim("action-ev"), null);
  assert.equal((await claim("action-ev")).status, "complete");
});

test("rejected credentials stop the attempt without refusing any source; renewed ones resume it", async () => {
  await trialItem("item-a");
  await trialItem("item-b");
  const first = await claim("action-cr", { token: "forged" });
  assert.equal(first.status, "incomplete");
  assert.equal(first.error, "respondent-credential-invalid");
  assert.deepEqual(first.items.map((i: any) => i.outcome), ["pending", "pending"]);
  for (const id of ["item-a", "item-b"]) assert.equal(await status(opOf("action-cr", id)), null);
  const renewed = await claim("action-cr", { token: accessToken("bob") });
  assert.equal(renewed.status, "complete");
  await assertContinued("action-cr", ["item-a", "item-b"]);
});

// --- review regression (69ddc582) ----------------------------------------------------------

test("a service-identity rejection at any step after C0 stops the attempt and leaves the operation resumable", async () => {
  for (const route of ["prepare", "ack-finalized", "activate", "ack-settled"]) {
    await h.resetFirestore(); await seedRecipients();
    await api.reset();
    await api.setBarrier("production", "open");
    const actionId = `action-id-${route}`;
    const S = `item-id-${route}`;
    await trialItem(S);
    // This one call carries an identity for another audience; every other call is sound.
    let rejected = false;
    const once = core.buildContinuationClient({
      audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(CONSOLE_SA, a),
      fetch: async (url: string, init: any) => {
        if (url.endsWith(`/${route}`) && !rejected) { rejected = true; init = { ...init, headers: { ...init.headers, "X-Caller-Identity": serviceToken(CONSOLE_SA, "urn:another") } }; }
        const res = await fetch(url, init);
        const text = await res.text();
        return { status: res.status, text: async () => text };
      },
    });
    const first = await claim(actionId, { c: once });
    assert.ok(rejected, route);
    assert.equal(first.status, "incomplete", route);
    assert.equal(first.error, "continuation-caller-invalid", route);
    assert.equal(first.items[0].outcome, "pending", route);
    const st = await status(opOf(actionId, S));
    assert.notEqual(st.operation.state, "cancelled", route);
    assert.equal(st.settlement.settled, false, route);
    // Sound credentials resume the same action to completion.
    const renewed = await claim(actionId);
    assert.equal(renewed.status, "complete", route);
    await assertContinued(actionId, [S]);
  }
});

// The users these tests continue responses to: a transfer's recipient must exist at C1.
async function seedRecipients() {
  await Promise.all(["alice", "bob", "carol", "canary-a", "canary-b"].map(uid => h.db.doc(`users/${uid}`).set({ uid }, { merge: true })));
}
