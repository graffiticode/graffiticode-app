// The console half of C4's protocol (c) (core/src/continuation-*.ts) against the graffiticode
// api's REAL continuation routes and store (c4-api.ts: the snapshot pinned to 2d80020b), each
// over the Firestore emulator in its own demo project. Only Google's ID-token verifier and the
// auth service's token check are stubbed. Nothing here reaches the network.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf } from "./helpers";
import { startC4Api, accessToken, serviceToken, AUDIENCE, CONSOLE_SA, RECOVERY_SA, type C4Api } from "./c4-api";

let h: Harness;
let api: C4Api;
let core: any;
let parseCode: any;
let mintSessionToken: any;

const INSTALLATION = "graffiticode";
const user = (uid: string) => ({ kind: "user", uid, installation: INSTALLATION });
const freePlan = (workspace: string) => ({ kind: "freePlan", uid: TRIAL_UID, workspace, installation: INSTALLATION });
const CANARY_S = "canary-session-item";
const CANARY_A = user("canary-a");
const CANARY_B = user("canary-b");

class Crash extends Error {}

before(async () => {
  h = await start();
  api = await startC4Api({ freePlanUid: TRIAL_UID, canarySessions: [CANARY_S], canaryPrincipals: [CANARY_A, CANARY_B] });
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/respondent-session")),
    ...(await import("@graffiticode-app/core/continuation-console")),
    ...(await import("@graffiticode-app/core/continuation-client")),
    ...(await import("@graffiticode-app/core/continuation-driver")),
    ...(await import("@graffiticode-app/core/continuation-locks")),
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
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; h.setTaskPostGate(null); });

// --- fixtures -----------------------------------------------------------------

const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["parks"]]]..';
// The same response revised: another program carrying the same session.
const REVISED = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["libraries"]]]..';
const fold = async (itemId: string, src = PROGRAM) => {
  const r = await parseCode({ lang: "0182", src, publicValues: { itemId } });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const itemPath = (uid: string, id: string) => `users/${uid}/items/${id}`;
const itemDoc = async (uid: string, id: string) => (await h.db.doc(itemPath(uid, id)).get()).data() ?? null;

// A respondent-bound source item S, holding its own session, with its task in the fake backend.
const seedSource = async (uid: string, S: string, extra: Record<string, unknown> = {}) => {
  const code = await fold(S);
  const taskId = h.addTask({ lang: "0182", code });
  await h.db.doc(itemPath(uid, S)).set({
    id: S, name: "civic priorities", lang: "0182", mark: 1, help: "[]", isPublic: false, client: "console",
    upstreamLangs: [], created: 1000, updated: 1000, taskId, code, respondentSession: S, ...extra,
  });
  return { taskId, code };
};

const client = (identity = (aud: string) => Promise.resolve(serviceToken(CONSOLE_SA, aud))) =>
  core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: identity });
const readTask = (taskId: string) => core.taskHead(taskId, { uid: "alice", token: userToken("alice") });

// A transfer of `from`'s S to `to`, by `from`'s verified credentials.
const transfer = (opId: string, S: string, { from = "alice", to = "bob", hooks = {}, c = client() }: any = {}) => core.runContinuation({
  client: c, opId, source: { uid: from, itemId: S }, action: { kind: "transfer", recipient: user(to) },
  respondent: { uid: from, accessToken: accessToken(from) }, freePlanUid: TRIAL_UID, readTask, hooks,
});
const credentialFor = (workspace: string) => mintSessionToken({ sessionNamespace: workspace, sessionUuid: "uuid-1" });
// A claim of the free-plan item S by `by`, presenting a credential for workspace `presented`.
const claim = async (opId: string, S: string, { presented = "ws-a", by = "bob", credential, hooks = {} }: any = {}) => core.runContinuation({
  client: client(), opId, source: { uid: TRIAL_UID, itemId: S }, action: { kind: "claim", claimId: `claim-${opId}` },
  respondent: { uid: by, accessToken: accessToken(by), workspace: presented, workspaceCredential: credential ?? await credentialFor(presented) },
  freePlanUid: TRIAL_UID, readTask, hooks,
});
const crashAfter = (step: string) => ({ after: (s: string) => { if (s === step) throw new Crash(step); } });

const apiStatus = async (opId: string) => {
  try {
    return await api.store.status({ opId });
  } catch (err: any) {
    if (err.code === "unknown-operation") return null;
    throw err;
  }
};
const binding = async (S: string, ns = "") => (await api.db.collection(`${ns}respondent-bindings`).get()).docs.map(d => d.data()).find(b => b.session === S) ?? null;
const history = async (S: string, ns = "") => (await api.db.collection(`${ns}respondent-binding-history`).get()).docs.map(d => d.data()).filter(x => x.session === S);
const consoleOp = async (opId: string, ns: "production" | "canary" = "production") => (await core.consoleOpRef(ns, opId).get()).data() ?? null;
const itemsOf = async (uid: string) => (await h.db.collection(`users/${uid}/items`).get()).docs.map((d: any) => d.data());

// The invariants of a finished operation, in both stores.
const assertCompleted = async (opId: string, S: string, { from = "alice", to = "bob", revision = 1 } = {}) => {
  const st = await apiStatus(opId);
  assert.equal(st.operation.state, "completed");
  assert.equal(st.settlement.settled, true);
  assert.equal(st.settlement.outcome, "completed");
  const D = st.operation.destination;
  const b = await binding(S);
  assert.deepEqual(b.active.principal, user(to));
  assert.equal(b.active.revision, revision);
  assert.equal(b.active.destination, D);
  assert.equal(b.prepared, null);
  assert.equal((await history(S)).filter(x => x.revision === revision).length, 1);
  const source = st.operation.source;
  const x = await itemDoc(from === "trial" ? TRIAL_UID : from, source);
  assert.deepEqual(x.continuation, { state: "read-only", opId, namespace: "production" });
  const t = await itemDoc(to, D);
  assert.equal(t.respondentSession, S);
  assert.equal(t.continuation, undefined);
  assert.deepEqual(core.surveySessions(t.code), [S]);
  assert.equal((await itemsOf(to)).filter((i: any) => i.id === D).length, 1);
  assert.equal((await consoleOp(opId)).state, "completed");
  return D;
};
const assertCancelled = async (opId: string, S: string, { from = "alice" } = {}) => {
  const st = await apiStatus(opId);
  assert.equal(st.operation.state, "cancelled");
  assert.equal(st.settlement.settled, true);
  assert.equal(st.settlement.outcome, "cancelled");
  assert.equal((await binding(S))?.active ?? null, null);
  assert.equal((await binding(S))?.prepared ?? null, null);
  assert.equal((await consoleOp(opId)).state, "cancelled");
  const x = await itemDoc(from, S);
  assert.equal(x.continuation, undefined, "the source is open again");
  const t = await itemDoc("bob", st.operation.destination);
  if (t) assert.equal(t.continuation.state, "cancelled");
};

// --- the whole operation ----------------------------------------------------------

test("a transfer runs C0 to settlement; both stores agree, and the locks hold until and after", async () => {
  const S = "item-S1";
  await seedSource("alice", S);
  const out = await transfer("op-1", S);
  assert.equal(out.outcome, "completed", JSON.stringify(out));
  assert.equal(out.revision, 1);
  const D = await assertCompleted("op-1", S);
  assert.equal(out.destination, D);
  const t = await itemDoc("bob", D);
  assert.deepEqual(t.continuedFrom, { item: S, opId: "op-1", revision: 1, namespace: "production" });
  assert.equal(t.taskId, null);

  // The read-only source takes no answer, edit or regeneration; only its archive state.
  const alice = { uid: "alice", token: userToken("alice") };
  const newTask = h.addTask({ lang: "0182", code: await fold(S, REVISED) });
  await assert.rejects(core.updateItem({ auth: alice, id: S, taskId: newTask }), (e: any) => e.reason === "respondent-session-continuing");
  await assert.rejects(core.updateItem({ auth: alice, id: S, name: "renamed" }), (e: any) => /continued/.test(e.message));
  await core.updateItem({ auth: alice, id: S, mark: 5 });
  assert.equal((await itemDoc("alice", S)).mark, 5);
  const gen = await h.gql(`mutation($itemId:String,$lang:String!,$prompt:String!,$modification:String!){
    startCodeGeneration(itemId:$itemId, lang:$lang, prompt:$prompt, modification:$modification, client:"mcp"){ itemId status } }`,
  { itemId: S, lang: "0182", prompt: "Answer it again.", modification: "Answer it again." }, { token: userToken("alice") });
  assert.match(errorOf(gen).message, /continued/);

  // The destination is posted under its new owner when first read, once unlocked.
  const bob = { uid: "bob", token: userToken("bob") };
  const read = await core.getItem({ auth: bob, id: D });
  assert.ok(read.taskId);

  // And continues again: revision 2, from the destination.
  const out2 = await transfer("op-2", D, { from: "bob", to: "carol" });
  assert.equal(out2.outcome, "completed", JSON.stringify(out2));
  assert.equal(out2.revision, 2);
  const b = await binding(S);
  assert.deepEqual(b.active.principal, user("carol"));
  assert.equal(b.active.revision, 2);
  assert.deepEqual((await history(S)).map(x => x.revision).sort(), [1, 2]);
  assert.equal((await itemDoc("bob", D)).continuation.state, "read-only");
});

test("a claim: the signed workspace credential is the only attestation, and workspaces stay apart", async () => {
  const S = "item-trial-S";
  await seedSource(TRIAL_UID, S, { freePlan: true, sessionNamespace: "ws-a", expiresAt: Date.now() + 3_600_000 });
  // A raw session uuid, or a credential for another workspace: refused before anything is registered.
  for (const credential of ["8f1c2d3e-0000-4000-8000-000000000000", await mintSessionToken({ sessionNamespace: "ws-b", sessionUuid: "u" })]) {
    const out = await claim("op-c1", S, { credential });
    assert.deepEqual([out.outcome, out.reason], ["refused", "workspace-unattested"]);
    assert.equal(await apiStatus("op-c1"), null);
  }
  // Workspace B's attested respondent can't claim workspace A's item: the api registers the
  // unbound session (it can't see the holder); C1 refuses, and the operation is cancelled.
  const other = await claim("op-c2", S, { presented: "ws-b" });
  assert.deepEqual([other.outcome, other.reason], ["refused", "not-respondent"]);
  const st = await apiStatus("op-c2");
  assert.equal(st.operation.state, "cancelled");
  assert.equal(st.operation.cancelReason, "allocation-refused");
  assert.equal(st.settlement.settled, true);
  assert.equal((await itemDoc(TRIAL_UID, S)).continuation, undefined);
  assert.equal((await itemsOf("bob")).length, 0);
  // The workspace's own: completed.
  const out = await claim("op-c3", S);
  assert.equal(out.outcome, "completed", JSON.stringify(out));
  const D = await assertCompleted("op-c3", S, { from: "trial" });
  assert.equal((await itemDoc("bob", D)).claimId, "claim-op-c3");
  assert.equal((await itemDoc("bob", D)).freePlan, undefined);
});

// --- crashes, replay, resumption --------------------------------------------------

test("a crash after any step resumes to the same single result", async () => {
  for (const step of ["C0", "C1", "C2", "C3", "C3a", "C4", "C5", "settled"]) {
    await h.resetFirestore(); await seedRecipients();
    await api.reset();
    await api.setBarrier("production", "open");
    const S = `item-crash-${step}`;
    await seedSource("alice", S);
    await assert.rejects(transfer(`op-${step}`, S, { hooks: crashAfter(step) }), Crash);
    const out = await transfer(`op-${step}`, S);
    assert.equal(out.outcome, "completed", `${step}: ${JSON.stringify(out)}`);
    await assertCompleted(`op-${step}`, S);
    assert.equal((await itemsOf("bob")).length, 1, `${step}: one destination`);
  }
});

test("replay: a finished operation answers from its records and writes nothing; another request under its id is refused", async () => {
  const S = "item-replay";
  await seedSource("alice", S);
  const first = await transfer("op-r", S);
  const D = await assertCompleted("op-r", S);
  const snap = async () => Promise.all([
    h.db.doc(itemPath("bob", D)).get(), h.db.doc(itemPath("alice", S)).get(), core.consoleOpRef("production", "op-r").get(),
    api.db.collection("respondent-bindings").get(),
  ]).then(([t, x, op, b]: any[]) => [t.updateTime.toMillis(), x.updateTime.toMillis(), op.updateTime.toMillis(), b.docs.map((d: any) => d.updateTime.toMillis())]);
  const before = await snap();
  const again = await transfer("op-r", S);
  assert.deepEqual(again, first);
  assert.deepEqual(await snap(), before);
  // The same opId with another recipient: operation-mismatch, nothing changed.
  const other = await transfer("op-r", S, { to: "carol" });
  assert.deepEqual([other.outcome, other.reason], ["refused", "operation-mismatch"]);
  assert.deepEqual(await snap(), before);
  assert.equal((await itemsOf("carol")).length, 0);
});

// --- source-version guards ------------------------------------------------------

test("a source that changed after C0 is refused at C1, and the operation cancelled cleanly", async () => {
  // Its version: a real save of another program between C0 and C1.
  const alice = { uid: "alice", token: userToken("alice") };
  const S = "item-version";
  await seedSource("alice", S);
  const revised = h.addTask({ lang: "0182", code: await fold(S, REVISED) });
  const bump = { after: async (s: string) => { if (s === "C0") await core.updateItem({ auth: alice, id: S, taskId: revised }); } };
  const out = await transfer("op-v", S, { hooks: bump });
  assert.deepEqual([out.outcome, out.reason], ["refused", "source-changed"]);
  await assertCancelled("op-v", S);
  assert.equal((await itemsOf("bob")).length, 0);
  // Its task, at the same version: the evidence no longer describes it.
  const S2 = "item-task";
  await seedSource("alice", S2);
  const other = h.addTask({ lang: "0182", code: await fold("item-another") });
  const swap = { after: async (s: string) => { if (s === "C0") await h.db.doc(itemPath("alice", S2)).update({ taskId: other }); } };
  const out2 = await transfer("op-t", S2, { hooks: swap });
  assert.deepEqual([out2.outcome, out2.reason], ["refused", "source-changed"]);
  await assertCancelled("op-t", S2);
  // A replay after the source changed is a different request: nothing is done.
  const S3 = "item-replay-changed";
  await seedSource("alice", S3);
  await assert.rejects(transfer("op-x", S3, { hooks: crashAfter("C0") }), Crash);
  await core.updateItem({ auth: alice, id: S3, taskId: h.addTask({ lang: "0182", code: await fold(S3, REVISED) }) });
  const out3 = await transfer("op-x", S3);
  assert.deepEqual([out3.outcome, out3.reason], ["refused", "operation-mismatch"]);
  assert.equal((await apiStatus("op-x")).operation.state, "registered");
  // The console finishes it by cancelling.
  const c = await core.cancelContinuation({ client: client(), opId: "op-x" });
  assert.equal(c.outcome, "cancelled");
  await assertCancelled("op-x", S3);
});

test("C1 refuses a source that isn't provably the session's: another session, a duplicate holder, a running generation, a sessionless item", async () => {
  // A historical copy carrying another item's session.
  await seedSource("alice", "item-copy");
  await h.db.doc(itemPath("alice", "item-copy")).update({ respondentSession: "item-elsewhere" });
  let out = await transfer("op-h", "item-copy");
  assert.deepEqual([out.outcome, out.reason], ["refused", "not-session-source"]);
  assert.equal(await apiStatus("op-h"), null);
  // A duplicate holder of the id.
  await seedSource("alice", "item-dup");
  await h.db.doc(itemPath("mallory", "item-dup")).set({ id: "item-dup", lang: "0182" });
  out = await transfer("op-d", "item-dup");
  assert.deepEqual([out.outcome, out.reason], ["refused", "item-ambiguous"]);
  await assertCancelled("op-d", "item-dup");
  // A generation running on the source.
  await seedSource("alice", "item-gen", { generation: { id: "g1", state: "running", deadlineAt: Date.now() + 600_000 } });
  out = await transfer("op-g", "item-gen");
  assert.deepEqual([out.outcome, out.reason], ["refused", "generation-in-progress"]);
  await assertCancelled("op-g", "item-gen");
  // No established session: nothing is registered.
  await seedSource("alice", "item-none");
  await h.db.doc(itemPath("alice", "item-none")).update({ respondentSession: null });
  out = await transfer("op-n", "item-none");
  assert.deepEqual([out.outcome, out.reason], ["refused", "not-session-source"]);
  assert.equal(await apiStatus("op-n"), null);
});

// --- cancellation races and delayed callbacks ----------------------------------------

test("cancel against activate: exactly one wins, and each side finishes consistently", async () => {
  for (let i = 0; i < 6; i++) {
    const S = `item-race-${i}`;
    await seedSource("alice", S);
    await assert.rejects(transfer(`op-race-${i}`, S, { hooks: crashAfter("C3a") }), Crash);
    const { operation } = await apiStatus(`op-race-${i}`);
    const c = client();
    const [a, x] = await Promise.allSettled([
      c.activate({ opId: operation.opId, namespace: operation.namespace }),
      c.cancel({ opId: operation.opId, namespace: operation.namespace, reason: "requested" }),
    ]);
    assert.equal([a, x].filter(r => r.status === "fulfilled").length, 1, `race ${i}: one winner`);
    let loser = ([a, x].find(r => r.status === "rejected") as PromiseRejectedResult).reason;
    // Emulator contention can abort the losing transaction (a temporary 503): its retry is refused.
    if (loser.temporary) {
      const retry = a.status === "rejected"
        ? c.activate({ opId: operation.opId, namespace: operation.namespace })
        : c.cancel({ opId: operation.opId, namespace: operation.namespace, reason: "requested" });
      loser = await retry.then(() => assert.fail("the retried loser succeeded"), (e: any) => e);
    }
    assert.ok(["operation-terminal", "past-point-of-no-return"].includes(loser.reason), loser.reason);
    // The driver finishes whichever side won.
    const out = await transfer(`op-race-${i}`, S);
    if (a.status === "fulfilled") { assert.equal(out.outcome, "completed"); await assertCompleted(`op-race-${i}`, S); } else { assert.equal(out.outcome, "cancelled"); await assertCancelled(`op-race-${i}`, S); }
  }
});

test("a driver racing a console cancellation ends in one consistent outcome", async () => {
  for (let i = 0; i < 5; i++) {
    const S = `item-dr-${i}`;
    await seedSource("alice", S);
    await assert.rejects(transfer(`op-dr-${i}`, S, { hooks: crashAfter(["C0", "C1", "C2", "C3", "C3a"][i]) }), Crash);
    const results = await Promise.allSettled([transfer(`op-dr-${i}`, S), core.cancelContinuation({ client: client(), opId: `op-dr-${i}` })]);
    // Whatever lost (a temporary conflict, a refused late step) is finished by a retry.
    const settled = await core.cancelContinuation({ client: client(), opId: `op-dr-${i}` }).catch((e: any) => ({ outcome: "error", e }));
    const st = await apiStatus(`op-dr-${i}`);
    if (st.operation.state === "completed") await assertCompleted(`op-dr-${i}`, S);
    else await assertCancelled(`op-dr-${i}`, S);
    assert.notEqual(settled.outcome, "error", String((settled as any).e));
    assert.ok(results.length === 2);
  }
});

test("delayed callbacks: a late C1, C3, C3a or C4 after the cancellation changes nothing", async () => {
  const S = "item-late";
  await seedSource("alice", S);
  // C1 delayed past the tombstone.
  await assert.rejects(transfer("op-l1", S, { hooks: crashAfter("C0") }), Crash);
  const registered = (await apiStatus("op-l1")).operation;
  assert.equal((await core.cancelContinuation({ client: client(), opId: "op-l1" })).outcome, "cancelled");
  const x = await itemDoc("alice", S);
  await assert.rejects(core.allocate({
    view: registered, sourcePrincipal: user("alice"), destPrincipal: user("bob"), sourceVersion: 1000,
    evidence: await readTask(x.taskId), proof: { kind: "transfer" }, freePlanUid: TRIAL_UID,
  }), (e: any) => e.reason === "continuation-cancelled");
  assert.equal((await itemDoc("alice", S)).continuation, undefined);
  assert.equal(await itemDoc("bob", registered.destination), null);
  // C3 delayed past a cancellation that reverted C1.
  await assert.rejects(transfer("op-l3", S, { hooks: crashAfter("C2") }), Crash);
  const prepared = (await apiStatus("op-l3")).operation;
  assert.equal((await core.cancelContinuation({ client: client(), opId: "op-l3" })).outcome, "cancelled");
  await assert.rejects(core.finalize(prepared), (e: any) => e.reason === "continuation-cancelled");
  await assertCancelled("op-l3", S);
  // C3a and C4 delayed past it: the api's terminal record refuses them.
  const c = client();
  await assert.rejects(c.ackFinalized({ opId: "op-l3", namespace: "production", revision: 1, destination: prepared.destination, source: S }), (e: any) => e.reason === "operation-terminal");
  await assert.rejects(c.activate({ opId: "op-l3", namespace: "production" }), (e: any) => e.reason === "operation-terminal");
  // A late cleanup can't undo a completed operation.
  await assert.rejects(transfer("op-l5", S, { hooks: crashAfter("C4") }), Crash);
  const completed = (await apiStatus("op-l5")).operation;
  assert.equal((await transfer("op-l5", S)).outcome, "completed");
  await assert.rejects(core.cleanup({ ...completed, state: "cancelled" }), (e: any) => e.reason === "unexpected-phase");
  await assertCompleted("op-l5", S);
});

// --- acknowledgements ----------------------------------------------------------

test("mismatched acknowledgements are refused and change nothing", async () => {
  const S = "item-ack";
  await seedSource("alice", S);
  await assert.rejects(transfer("op-a", S, { hooks: crashAfter("C3") }), Crash);
  const view = (await apiStatus("op-a")).operation;
  const c = client();
  const good = { opId: "op-a", namespace: "production", revision: 1, destination: view.destination, source: S };
  for (const bad of [{ revision: 2 }, { destination: "elsewhere" }, { source: "item-other" }]) {
    await assert.rejects(c.ackFinalized({ ...good, ...bad }), (e: any) => e.reason === "ack-mismatch" && !e.temporary);
  }
  assert.equal((await apiStatus("op-a")).operation.ack.finalized, undefined);
  // Settled before the operation is terminal, or with another outcome than its own.
  await assert.rejects(c.ackSettled({ opId: "op-a", namespace: "production", outcome: "completed" }), (e: any) => e.reason === "not-terminal");
  // The console's own steps check the api's answer against its record.
  await assert.rejects(core.finalize({ ...view, destination: "elsewhere" }), (e: any) => e.reason === "operation-mismatch");
  // Finish, then a wrong settled outcome.
  assert.equal((await transfer("op-a", S)).outcome, "completed");
  await assert.rejects(c.ackSettled({ opId: "op-a", namespace: "production", outcome: "cancelled" }), (e: any) => e.reason === "console-not-settled");
  await assertCompleted("op-a", S);
});

test("settlement: unsettled until the console's last step, then settled once", async () => {
  const S = "item-settle";
  await seedSource("alice", S);
  await assert.rejects(transfer("op-s", S, { hooks: crashAfter("C5") }), Crash);
  const listed = await api.store.unsettled({ namespace: "production", before: Date.now() + 1000 });
  assert.deepEqual(listed.operations.map((o: any) => o.opId), ["op-s"]);
  assert.equal((await apiStatus("op-s")).settlement.settled, false);
  assert.equal((await transfer("op-s", S)).outcome, "completed");
  assert.deepEqual((await api.store.unsettled({ namespace: "production", before: Date.now() + 1000 })).operations, []);
  const at = (await apiStatus("op-s")).settlement.at;
  await transfer("op-s", S);
  assert.equal((await apiStatus("op-s")).settlement.at, at);
});

// --- namespaces -------------------------------------------------------------

test("namespaces: a canary operation stays in the canary records of both stores, with its own barrier", async () => {
  await seedSource("canary-a", CANARY_S);
  const canary = (opId: string) => transfer(opId, CANARY_S, { from: "canary-a", to: "canary-b" });
  // The canary barrier is separate (closed: a temporary refusal, nothing created).
  await assert.rejects(canary("op-cn"), (e: any) => e.reason === "barrier-closed" && e.temporary);
  assert.equal(await apiStatus("op-cn"), null);
  await api.setBarrier("canary", "open");
  await api.setBarrier("production", "closed");
  const out = await canary("op-cn");
  assert.equal(out.outcome, "completed", JSON.stringify(out));
  assert.equal(out.namespace, "canary");
  assert.equal(await consoleOp("op-cn", "production"), null);
  assert.equal((await consoleOp("op-cn", "canary")).state, "completed");
  assert.equal(await binding(CANARY_S), null);
  assert.equal((await binding(CANARY_S, "canary-")).active.revision, 1);
  assert.deepEqual((await itemDoc("canary-a", CANARY_S)).continuation, { state: "read-only", opId: "op-cn", namespace: "canary" });
  // Every later step must name the recorded namespace.
  await assert.rejects(client().activate({ opId: "op-cn", namespace: "production" }), (e: any) => e.reason === "namespace-mismatch");
  // A production session while the production barrier is closed: temporary, nothing created.
  await seedSource("alice", "item-prod");
  await assert.rejects(transfer("op-p", "item-prod"), (e: any) => e.reason === "barrier-closed" && e.temporary);
  assert.equal(await apiStatus("op-p"), null);
  assert.equal(await consoleOp("op-p"), null);
});

test("the canary list admits only canary-owned principals", async () => {
  await api.setBarrier("canary", "open");
  await seedSource("alice", CANARY_S);
  const out = await transfer("op-cf", CANARY_S);
  assert.deepEqual([out.outcome, out.reason], ["refused", "canary-fixture-only"]);
  assert.equal(await apiStatus("op-cf"), null);
});

// --- identity, credentials, defaults ---------------------------------------------------

test("service identity and respondent credentials: fail closed, nothing registered", async () => {
  const S = "item-id";
  await seedSource("alice", S);
  const cases: Array<[string, any, (o: any) => boolean]> = [
    ["another audience", client(aud => Promise.resolve(serviceToken(CONSOLE_SA, `${aud}:other`))), o => o.reason === "continuation-caller-invalid"],
    ["the recovery identity", client(aud => Promise.resolve(serviceToken(RECOVERY_SA, aud))), o => o.reason === "continuation-role-not-allowed"],
    ["an unlisted caller", client(aud => Promise.resolve(serviceToken("someone@x.iam.gserviceaccount.com", aud))), o => o.reason === "continuation-caller-not-allowed"],
  ];
  for (const [name, c, ok] of cases) {
    const out = await transfer("op-i", S, { c });
    assert.equal(out.outcome, "refused", name);
    assert.ok(ok(out), `${name}: ${out.reason}`);
  }
  // No identity available: temporary.
  await assert.rejects(transfer("op-i", S, { c: client(() => Promise.reject(new Error("no metadata server"))) }), (e: any) => e.reason === "continuation-identity-unavailable" && e.temporary);
  // The respondent's credential: missing, invalid, or the auth service unavailable.
  const base = { client: client(), opId: "op-i", source: { uid: "alice", itemId: S }, action: { kind: "transfer", recipient: user("bob") }, freePlanUid: TRIAL_UID, readTask };
  assert.equal((await core.runContinuation({ ...base, respondent: { uid: "alice", accessToken: "" } })).reason, "respondent-credential-missing");
  assert.equal((await core.runContinuation({ ...base, respondent: { uid: "alice", accessToken: "forged" } })).reason, "respondent-credential-invalid");
  await assert.rejects(core.runContinuation({ ...base, respondent: { uid: "alice", accessToken: "auth-unavailable" } }), (e: any) => e.reason === "respondent-credential-unavailable" && e.temporary);
  // Another respondent can't name alice's item as their source.
  const mallory = await core.runContinuation({ ...base, opId: "op-m", respondent: { uid: "mallory", accessToken: accessToken("mallory") } });
  assert.deepEqual([mallory.outcome, mallory.reason], ["refused", "not-respondent"]);
  assert.equal(await apiStatus("op-m"), null);
  // A free-plan respondent without an attested workspace, and a claim by the trial account.
  const trial = await core.runContinuation({ ...base, opId: "op-tr", source: { uid: TRIAL_UID, itemId: S }, respondent: { uid: TRIAL_UID, accessToken: accessToken(TRIAL_UID) } });
  assert.equal(trial.reason, "respondent-unattested");
  const byTrial = await core.runContinuation({ ...base, opId: "op-tc", action: { kind: "claim", claimId: "c" }, source: { uid: TRIAL_UID, itemId: S }, respondent: { uid: TRIAL_UID, accessToken: accessToken(TRIAL_UID), workspace: "ws-a", workspaceCredential: await credentialFor("ws-a") } });
  assert.equal(byTrial.reason, "claim-needs-user");
  assert.equal(await apiStatus("op-i"), null);
  assert.equal((await itemDoc("alice", S)).continuation, undefined);
});

test("inactive by default: no client without an explicit audience, nothing called with the flag off, no free-plan destination", async () => {
  assert.equal(core.parseContinuationClientConfig({}), null);
  assert.equal(core.continuationClientFromEnv({}), null);
  assert.match(core.parseContinuationClientConfig({ CONTINUATION_API_AUDIENCE: "urn:graffiticode:api", CONTINUATION_API_URL: "http://x" }).error, /differ/);
  let calls = 0;
  const counting = core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(CONSOLE_SA, a), fetch: async (...args: any[]) => { calls++; return fetch(...(args as [any, any])); } });
  const S = "item-off";
  await seedSource("alice", S);
  delete process.env.RESPONDENT_SESSIONS;
  assert.equal((await transfer("op-off", S, { c: counting })).reason, "respondent-sessions-off");
  process.env.RESPONDENT_SESSIONS = "on";
  const toTrial = await core.runContinuation({
    client: counting, opId: "op-fp", source: { uid: "alice", itemId: S }, action: { kind: "transfer", recipient: freePlan("ws-a") },
    respondent: { uid: "alice", accessToken: accessToken("alice") }, freePlanUid: TRIAL_UID, readTask,
  });
  assert.equal(toTrial.reason, "destination-unsupported");
  assert.equal(calls, 0);
});

// --- the item locks between C1 and C5 --------------------------------------------------

test("between C1 and C5 neither item takes a write, and a pending destination isn't posted", async () => {
  const S = "item-locks";
  await seedSource("alice", S);
  const alice = { uid: "alice", token: userToken("alice") };
  const bob = { uid: "bob", token: userToken("bob") };
  const newTask = h.addTask({ lang: "0182", code: await fold(S, REVISED) });
  for (const step of ["C1", "C3"]) {
    await assert.rejects(transfer(`op-k-${step}`, S, { hooks: crashAfter(step) }), Crash);
    const { operation } = await apiStatus(`op-k-${step}`);
    const D = operation.destination;
    assert.equal((await itemDoc("alice", S)).continuation.state, step === "C1" ? "continuing" : "read-only");
    assert.equal((await itemDoc("bob", D)).continuation.state, step === "C1" ? "pending" : "finalizing");
    const before = [await itemDoc("alice", S), await itemDoc("bob", D)];
    await assert.rejects(core.updateItem({ auth: alice, id: S, taskId: newTask }), (e: any) => e.reason === "respondent-session-continuing");
    await assert.rejects(core.updateItem({ auth: alice, id: S, mark: 5 }), (e: any) => e.reason === "respondent-session-continuing");
    await assert.rejects(core.updateItem({ auth: bob, id: D, name: "mine" }), (e: any) => e.reason === "respondent-session-continuing");
    // Reading the pending destination finds nothing (continuation-visibility.test.ts), and
    // posts or writes nothing.
    assert.equal(await core.getItem({ auth: bob, id: D }), null);
    assert.deepEqual([await itemDoc("alice", S), await itemDoc("bob", D)], before);
    // Cancelled: the source is open again and takes writes; the destination stays unusable.
    assert.equal((await core.cancelContinuation({ client: client(), opId: `op-k-${step}` })).outcome, "cancelled");
    await core.updateItem({ auth: alice, id: S, name: `renamed-${step}` });
    assert.equal((await itemDoc("alice", S)).name, `renamed-${step}`);
    await assert.rejects(core.updateItem({ auth: bob, id: D, name: "mine" }), (e: any) => e.reason === "respondent-session-continuing");
    assert.equal(await core.getItem({ auth: bob, id: D }), null);
    assert.equal((await itemDoc("bob", D)).taskId, null);
  }
});

test("a save racing a continuation: the destination always copies the source's final program", async () => {
  const alice = { uid: "alice", token: userToken("alice") };
  const outcomes = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const S = `item-save-race-${i}`;
    const { taskId: original } = await seedSource("alice", S);
    const newTask = h.addTask({ lang: "0182", code: await fold(S, REVISED) });
    const [save, run] = await Promise.allSettled([
      core.updateItem({ auth: alice, id: S, taskId: newTask }),
      transfer(`op-sr-${i}`, S),
    ]);
    assert.equal(run.status, "fulfilled", String((run as any).reason));
    const out = (run as PromiseFulfilledResult<any>).value;
    const x = await itemDoc("alice", S);
    if (out.outcome === "completed") {
      // The save landed before C0 read the source, or it was refused by the lock: never after.
      const D = await assertCompleted(`op-sr-${i}`, S);
      const t = await itemDoc("bob", D);
      assert.deepEqual(t.code, (await readTask(x.taskId)).code);
      assert.equal(save.status === "fulfilled" ? x.taskId : original, x.taskId);
      if (save.status === "rejected") assert.equal((save as any).reason.reason, "respondent-session-continuing");
      outcomes.add(save.status === "fulfilled" ? "save-then-continue" : "continue-refused-save");
    } else {
      // The save landed between C0 and C1: C1 refused the changed source, and nothing is locked.
      assert.deepEqual([out.outcome, out.reason], ["refused", "source-changed"]);
      assert.equal(save.status, "fulfilled", String((save as any).reason));
      assert.equal(x.taskId, newTask);
      await assertCancelled(`op-sr-${i}`, S);
      outcomes.add("save-then-refused");
    }
  }
  assert.ok(outcomes.size >= 1);
});

test("with the flag on, a rename of an unlocked respondent-bound item still lands", async () => {
  const S = "item-meta";
  await seedSource("alice", S);
  const alice = { uid: "alice", token: userToken("alice") };
  await core.updateItem({ auth: alice, id: S, name: "plain rename" });
  assert.equal((await itemDoc("alice", S)).name, "plain rename");
});

test("the api under test is the pinned snapshot, on a loopback emulator only", async () => {
  const { verifySnapshot, assertLoopbackEmulator } = await import("./c4-api");
  const manifest = verifySnapshot();
  assert.equal(manifest.commit, "2d80020b5b6e700f54848b9b64175669e45caa0d");
  assert.deepEqual(manifest.files.map((f: any) => f.path).sort(), [
    "packages/api/src/assignments.js", "packages/api/src/continuations.js", "packages/api/src/errors/http.js",
    "packages/api/src/respondent.js", "packages/api/src/routes/continuations.js", "packages/api/src/storage/firebase.js",
    "packages/common/src/failures.ts",
  ]);
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  try {
    for (const bad of ["firestore.googleapis.com:443", "10.0.0.5:8085", ""]) {
      process.env.FIRESTORE_EMULATOR_HOST = bad;
      assert.throws(() => assertLoopbackEmulator(["demo-c4-api"]), /loopback/);
    }
    process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8085";
    assert.throws(() => assertLoopbackEmulator(["graffiticode"]), /demo project/);
  } finally {
    process.env.FIRESTORE_EMULATOR_HOST = host;
  }
});

// --- review regressions (58b11ef6) ---------------------------------------------------------

test("every program write moves the source's version, even on a fixed clock: an earlier C0 can't complete with a newer program", async () => {
  const S = "item-fixed-clock";
  await seedSource("alice", S);
  const alice = { uid: "alice", token: userToken("alice") };
  await assert.rejects(transfer("op-fc", S, { hooks: crashAfter("C0") }), Crash);
  const realNow = Date.now;
  const newTask = h.addTask({ lang: "0182", code: await fold(S, REVISED) });
  Date.now = () => 1000; // the seeded `updated`: the save doesn't move it
  try {
    await core.updateItem({ auth: alice, id: S, taskId: newTask });
  } finally {
    Date.now = realNow;
  }
  const x = await itemDoc("alice", S);
  assert.equal(x.taskId, newTask);
  assert.equal(x.updated, 1000);
  assert.equal(x.contentRevision, 1);
  const out = await transfer("op-fc", S);
  assert.deepEqual([out.outcome, out.reason], ["refused", "operation-mismatch"]);
  assert.equal(await binding(S), null);
  assert.equal((await itemsOf("bob")).length, 0);
  // The generation worker's commit moves it too.
  h.setLlm(() => "```\n" + REVISED + "\n```");
  const gen = await h.gql(`mutation($itemId:String,$lang:String!,$prompt:String!,$modification:String!,$currentSrc:String){
    startCodeGeneration(itemId:$itemId, lang:$lang, prompt:$prompt, modification:$modification, currentSrc:$currentSrc, client:"mcp"){ itemId status } }`,
  { itemId: S, lang: "0182", prompt: "Change my answer.", modification: "Change my answer.", currentSrc: PROGRAM }, { token: userToken("alice") });
  assert.equal(gen.body.errors, undefined, JSON.stringify(gen.body.errors));
  await h.drainJobs();
  const after = await itemDoc("alice", S);
  assert.equal(after.generationStatus, "ready", after.generationError);
  assert.equal(after.contentRevision, 2);
});

test("a completed free-plan source can be archived, and keeps its expiry", async () => {
  const S = "item-trial-archive";
  const expiresAt = Date.now() + 3_600_000;
  await seedSource(TRIAL_UID, S, { freePlan: true, sessionNamespace: "ws-a", expiresAt });
  assert.equal((await claim("op-ta", S)).outcome, "completed");
  const trial = { uid: TRIAL_UID, token: "free-plan", freePlan: true, sessionNamespace: "ws-a" };
  await core.updateItem({ auth: trial, id: S, mark: 5 });
  const x = await itemDoc(TRIAL_UID, S);
  assert.equal(x.mark, 5);
  assert.equal(x.expiresAt, expiresAt);
  assert.equal(x.continuation.state, "read-only");
  // Anything else is still refused.
  await assert.rejects(core.updateItem({ auth: trial, id: S, name: "x" }), (e: any) => e.reason === "respondent-session-continuing");
});

test("a replayed cancellation cleanup writes nothing", async () => {
  const S = "item-cancel-replay";
  await seedSource("alice", S);
  await assert.rejects(transfer("op-cr", S, { hooks: crashAfter("C1") }), Crash);
  assert.equal((await core.cancelContinuation({ client: client(), opId: "op-cr" })).outcome, "cancelled");
  const view = (await apiStatus("op-cr")).operation;
  const D = view.destination;
  const times = async () => Promise.all([core.consoleOpRef("production", "op-cr").get(), h.db.doc(itemPath("alice", S)).get(), h.db.doc(itemPath("bob", D)).get()])
    .then((snaps: any[]) => snaps.map(s => s.updateTime.toMillis()));
  const before = await times();
  const op = await core.cleanup(view);
  assert.equal(op.state, "cancelled");
  assert.equal((await core.cancelContinuation({ client: client(), opId: "op-cr" })).outcome, "cancelled");
  assert.equal((await transfer("op-cr", S)).outcome, "cancelled");
  assert.deepEqual(await times(), before);
});

// --- review regressions (28c37842) ---------------------------------------------------------

test("a delayed re-post can't overwrite an item that moved on: another read, a save, a continuation", async () => {
  const S = "item-repost";
  await seedSource("alice", S);
  assert.equal((await transfer("op-rp1", S)).outcome, "completed");
  const D = (await apiStatus("op-rp1")).operation.destination;
  const bob = { uid: "bob", token: userToken("bob") };
  const ref = h.db.doc(itemPath("bob", D));
  assert.equal((await ref.get()).data().taskId, null);
  // Two reads of the unlocked destination (getItem and getItems) post its task, and stall there.
  let entered = 0;
  let release!: () => void;
  const released = new Promise<void>(r => { release = r; });
  h.setTaskPostGate(async () => { entered++; await released; });
  const stalled = [core.getItem({ auth: bob, id: D }), core.getItems({ auth: bob, lang: "0182" })];
  for (let i = 0; entered < 2; i++) {
    assert.ok(i < 200, `the reads reached the gate: ${entered}`);
    await new Promise(r => setTimeout(r, 25));
  }
  h.setTaskPostGate(null);
  try {
    // Meanwhile: another read re-posts it, its owner saves a revised program, and continues it.
    assert.ok((await core.getItem({ auth: bob, id: D })).taskId);
    const revised = h.addTask({ lang: "0182", code: await fold(S, REVISED) });
    await core.updateItem({ auth: bob, id: D, taskId: revised });
    assert.equal((await transfer("op-rp2", D, { from: "bob", to: "carol" })).outcome, "completed");
  } finally {
    release();
  }
  const before = (await ref.get()).data();
  assert.equal(before.continuation.state, "read-only");
  await Promise.all(stalled);
  // The stalled reads committed nothing: the source is as the continuation left it.
  assert.deepEqual((await ref.get()).data(), before);
  assert.equal(before.contentRevision, 2);
  // A re-post that wins its race writes once.
  const fresh = "item-repost-fresh";
  await h.db.doc(itemPath("bob", fresh)).set({ id: fresh, lang: "0182", code: before.code, taskId: null, created: 1, updated: 1 });
  const read = (await h.db.doc(itemPath("bob", fresh)).get()).data();
  const posted = h.addTask({ lang: "0182", code: before.code });
  assert.deepEqual(await core.commitRepostedTask(h.db.doc(itemPath("bob", fresh)), read, posted), { written: true, taskId: posted });
  assert.deepEqual(await core.commitRepostedTask(h.db.doc(itemPath("bob", fresh)), read, "another"), { written: false, taskId: posted });
  assert.equal((await itemDoc("bob", fresh)).contentRevision, 1);
});

test("a malformed success is retried, never taken as a refusal: a prepared operation isn't cancelled", async () => {
  const S = "item-corrupt";
  await seedSource("alice", S);
  // A client whose C2 answer loses its destination on the way back; the api committed C2.
  const corrupting = core.buildContinuationClient({
    audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(CONSOLE_SA, a),
    fetch: async (url: string, init: any) => {
      const res = await fetch(url, init);
      const text = await res.text();
      if (!url.endsWith("/prepare")) return { status: res.status, text: async () => text };
      const body = JSON.parse(text);
      delete body.data.destination;
      return { status: res.status, text: async () => JSON.stringify(body) };
    },
  });
  await assert.rejects(transfer("op-cp", S, { c: corrupting }), (e: any) => e.reason === "continuation-response-invalid" && e.temporary);
  const st = await apiStatus("op-cp");
  assert.equal(st.operation.state, "prepared");
  assert.equal(st.operation.cancelReason, null);
  assert.equal((await consoleOp("op-cp")).state, "allocated");
  // Retried with a sound client: it completes.
  assert.equal((await transfer("op-cp", S)).outcome, "completed");
  await assertCompleted("op-cp", S);
});

// The users these tests continue responses to: a transfer's recipient must exist at C1.
async function seedRecipients() {
  await Promise.all(["alice", "bob", "carol", "canary-a", "canary-b"].map(uid => h.db.doc(`users/${uid}`).set({ uid }, { merge: true })));
}
