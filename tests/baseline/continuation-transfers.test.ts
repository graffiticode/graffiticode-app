// Transfer orchestration (core/src/continuation-transfers.ts) against the graffiticode api's REAL
// continuation routes and store from the pinned snapshot (c4-api.ts), the api and the console in
// separate demo projects on the loopback emulator. Only Google's ID-token verifier and the auth
// service's token check are stubbed. Not wired: called directly.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { startC4Api, accessToken, serviceToken, AUDIENCE, CONSOLE_SA, RECOVERY_SA, type C4Api } from "./c4-api";

let h: Harness;
let api: C4Api;
let core: any;
let parseCode: any;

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
    ...(await import("@graffiticode-app/core/continuation-transfers")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
});
after(async () => { await api?.stop(); await h?.stop(); });
beforeEach(async () => {
  await reset();
  process.env.RESPONDENT_SESSIONS = "on";
});
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

const reset = async () => {
  await h.resetFirestore();
  await api.reset();
  await api.setBarrier("production", "open");
  for (const uid of ["alice", "bob", "carol"]) await h.db.doc(`users/${uid}`).set({ uid });
  await h.db.doc(`users/${TRIAL_UID}`).set({ uid: TRIAL_UID });
};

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

// A response in a user's items.
const userItem = async (id: string, { uid = "alice", lang = "0182", taskLang = lang, session = id as string | null, src = PROGRAM, foldWith = id, extra = {} as Record<string, unknown> } = {}) => {
  const code = taskLang === "0182" ? await fold(foldWith, src) : { root: 1, "1": { tag: "PROG", elts: [] } };
  const doc: Record<string, unknown> = {
    id, name: id, lang, mark: 1, help: "[]", isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1,
    taskId: h.addTask({ lang: taskLang, code }), code, ...extra,
  };
  if (session !== null) doc.respondentSession = session;
  await ref(uid, id).set(doc);
};

const client = () => core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(CONSOLE_SA, a) });
const recoveryClient = () => core.buildContinuationClient({ audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(RECOVERY_SA, a) });
const readerFor = (uid: string) => (taskId: string) => core.taskHead(taskId, { uid, token: userToken(uid) });
const transfer = (actionId: string, { by = "alice", item = "item-a", to = "bob", token = accessToken(by), workspace, hooks = {}, reader = readerFor(by), c = client() }: any = {}) =>
  core.transferResponse({
    client: c, actionId, itemId: item, recipientUid: to, freePlanUid: TRIAL_UID, readTask: reader, hooks,
    sender: { uid: by, accessToken: token, ...(workspace ? { workspace } : {}) },
  });
const opOf = (actionId: string, item = "item-a", uid = "alice") => core.transferOpId(actionId, { uid, itemId: item });
const status = async (opId: string) => {
  try { return await api.store.status({ opId }); } catch (e: any) { if (e.code === "unknown-operation") return null; throw e; }
};
class Crash extends Error {}

// Continued exactly once, to `to`: one destination carrying the source's session, the source read-only.
const assertTransferred = async (actionId: string, { item = "item-a", from = "alice", to = "bob" } = {}) => {
  const st = await status(opOf(actionId, item, from));
  assert.deepEqual([st.operation.state, st.settlement.settled], ["completed", true]);
  const mine = (await itemsOf(to)).filter((i: any) => i.continuedFrom?.item === item);
  assert.equal(mine.length, 1, "one destination");
  assert.equal(mine[0].respondentSession, (await itemDoc(from, item)).respondentSession);
  assert.equal((await itemDoc(from, item)).continuation.state, "read-only");
  return mine[0];
};
// Nothing at all was done for a source: no operation, no lock, its session as it was.
const assertUntouched = async (actionId: string, item: string, session: string | undefined, uid = "alice") => {
  assert.equal(await status(opOf(actionId, item, uid)), null, item);
  const d = await itemDoc(uid, item);
  assert.equal(d.continuation, undefined, item);
  assert.equal(d.respondentSession, session, item);
};

// --- the transfer ------------------------------------------------------------------

test("a transfer continues the response to the recipient once; its record holds no credential, and a retry writes nothing", async () => {
  await userItem("item-a");
  const first = await transfer("action-1");
  assert.equal(first.status, "complete");
  assert.deepEqual(first.source, { uid: "alice", itemId: "item-a" });
  assert.deepEqual(first.destination, { kind: "user", uid: "bob", installation: "graffiticode" });
  assert.equal(first.item.outcome, "completed");
  const D = await assertTransferred("action-1");
  assert.equal(first.item.destination, D.id);
  assert.equal((await itemsOf("bob")).length, 1);
  const { registration, outcome } = await core.readTransfer("action-1");
  assert.equal(registration.opId, opOf("action-1"));
  assert.deepEqual(registration.frozen, { session: "item-a", expectedRevision: 0, sourceVersion: 0, taskId: (await itemDoc("alice", "item-a")).taskId });
  assert.ok(!JSON.stringify(registration).includes(accessToken("alice")));
  assert.equal(outcome.outcome, "completed");
  const times = async () => (await h.db.collectionGroup("children").get()).docs.map((d: any) => d.updateTime.toMillis()).sort();
  const before = await times();
  assert.deepEqual(await transfer("action-1"), first);
  assert.deepEqual(await times(), before);
});

test("a crash at any point resumes to the same single result", async () => {
  for (const step of ["registered", "C0", "C1", "C2", "C3", "C3a", "C4", "C5", "settled"]) {
    await reset();
    await userItem("item-a");
    const actionId = `action-crash-${step}`;
    const hooks = step === "registered"
      ? { registered: () => { throw new Crash(step); } }
      : { after: (s: string) => { if (s === step) throw new Crash(step); } };
    await assert.rejects(transfer(actionId, { hooks }), Crash, step);
    const out = await transfer(actionId);
    assert.equal(out.status, "complete", step);
    await assertTransferred(actionId);
    assert.equal((await itemsOf("bob")).length, 1, step);
  }
});

test("concurrent retries of one action continue the response once", async () => {
  await userItem("item-a");
  const results = await Promise.allSettled([transfer("action-c"), transfer("action-c"), transfer("action-c")]);
  // Whatever lost a race on a step (a temporary conflict) is finished by one more retry.
  const final = await transfer("action-c");
  assert.equal(final.status, "complete", JSON.stringify(final));
  await assertTransferred("action-c");
  assert.equal((await itemsOf("bob")).length, 1);
  for (const r of results) if (r.status === "fulfilled" && r.value.status === "complete") assert.deepEqual(r.value, final);
});

test("the action id is bound to its sender, source and recipient: any other reuse is transfer-mismatch, and nothing is done", async () => {
  await userItem("item-a");
  await userItem("item-b");
  await userItem("item-c", { uid: "carol" });
  const first = await transfer("action-m");
  const registration = (await core.readTransfer("action-m")).registration;
  for (const other of [{ to: "carol" }, { item: "item-b" }, { by: "carol", item: "item-c" }]) {
    assert.deepEqual(await transfer("action-m", other), { status: "refused", reason: "transfer-mismatch" }, JSON.stringify(other));
  }
  assert.deepEqual((await core.readTransfer("action-m")).registration, registration);
  assert.equal((await itemsOf("carol")).length, 1);
  await assertUntouched("action-m", "item-b", "item-b");
  await assertUntouched("action-m", "item-c", "item-c", "carol");
  assert.deepEqual(await transfer("action-m"), first);
});

test("the source's input is frozen at registration: a source changed afterwards is refused cleanly, and stays refused", async () => {
  await userItem("item-a");
  const registered = async () => {
    const revised = h.addTask({ lang: "0182", code: await fold("item-a", 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["libraries"]]]..') });
    await ref("alice", "item-a").update({ taskId: revised, contentRevision: 1 });
  };
  const out = await transfer("action-f", { hooks: { registered } });
  assert.deepEqual([out.status, out.item.outcome, out.item.reason], ["complete", "refused", "source-changed"]);
  // The operation was finished before the refusal was recorded.
  const st = await status(opOf("action-f"));
  assert.deepEqual([st.operation.state, st.settlement.settled, st.settlement.outcome], ["cancelled", true, "cancelled"]);
  assert.equal((await itemDoc("alice", "item-a")).continuation, undefined);
  assert.equal((await itemsOf("bob")).length, 0);
  // A retry doesn't revisit it; a new action transfers the revised source.
  assert.deepEqual(await transfer("action-f"), out);
  assert.equal((await transfer("action-f2")).status, "complete");
  await assertTransferred("action-f2");
});

test("a source that changes while it is being registered is read again: the registration freezes what it holds", async () => {
  await userItem("item-a");
  let edited = false;
  const reader = async (taskId: string) => {
    const head = await readerFor("alice")(taskId);
    if (!edited) { edited = true; await ref("alice", "item-a").update({ contentRevision: 1 }); }
    return head;
  };
  const out = await transfer("action-ch", { reader });
  assert.equal(out.status, "complete");
  assert.equal((await core.readTransfer("action-ch")).registration.frozen.sourceVersion, 1);
  await assertTransferred("action-ch");
});

// --- operations this request doesn't own ------------------------------------------------

// Alice's own direct continuation to carol under the transfer's opId: another request.
const othersOperation = (actionId: string, crashAfter: string) => core.runContinuation({
  client: client(), opId: opOf(actionId), source: { uid: "alice", itemId: "item-a" },
  action: { kind: "transfer", recipient: { kind: "user", uid: "carol", installation: "graffiticode" } },
  respondent: { uid: "alice", accessToken: accessToken("alice") }, freePlanUid: TRIAL_UID, readTask: readerFor("alice"),
  hooks: { after: (s: string) => { if (s === crashAfter) throw new Crash(s); } },
});

test("another request's operation under the transfer's opId, before C4: never cancelled or advanced", async () => {
  await userItem("item-a");
  await assert.rejects(othersOperation("action-k1", "C1"), Crash);
  const out = await transfer("action-k1");
  assert.deepEqual([out.item.outcome, out.item.reason], ["refused", "operation-mismatch"]);
  const st = await status(opOf("action-k1"));
  assert.deepEqual([st.operation.state, st.settlement.settled], ["registered", false]);
  assert.equal((await itemDoc("alice", "item-a")).continuation.state, "continuing");
  assert.equal((await itemsOf("bob")).length, 0);
  // Recovery finishes it on its own terms.
  await core.runRecoveryPass({ recoveryClient: recoveryClient(), consoleClient: client(), now: () => Date.now() + 16 * 60_000 });
  assert.equal((await status(opOf("action-k1"))).settlement.settled, true);
});

test("another request's operation under the transfer's opId, after C4: never adopted as this transfer's success", async () => {
  await userItem("item-a");
  await assert.rejects(othersOperation("action-k2", "C4"), Crash);
  const out = await transfer("action-k2");
  assert.deepEqual([out.item.outcome, out.item.reason, out.item.destination], ["refused", "operation-mismatch", undefined]);
  assert.equal((await itemsOf("bob")).length, 0);
  const st = await status(opOf("action-k2"));
  assert.deepEqual([st.operation.state, st.settlement.settled], ["completed", false]);
  assert.equal((await itemsOf("carol"))[0].continuation.state, "finalizing");
});

test("a source held by another operation: this transfer waits, never touching it, and completes once it is gone", async () => {
  await userItem("item-a");
  // Another continuation of item-a, under its own opId, stopped after C1 (the source is locked).
  await assert.rejects(core.runContinuation({
    client: client(), opId: "op-other", source: { uid: "alice", itemId: "item-a" },
    action: { kind: "transfer", recipient: { kind: "user", uid: "carol", installation: "graffiticode" } },
    respondent: { uid: "alice", accessToken: accessToken("alice") }, freePlanUid: TRIAL_UID, readTask: readerFor("alice"),
    hooks: { after: (s: string) => { if (s === "C1") throw new Crash(s); } },
  }), Crash);
  const out = await transfer("action-busy");
  assert.equal(out.status, "incomplete", JSON.stringify(out));
  assert.deepEqual([out.item.outcome, out.item.lastError], ["pending", "source-continuing"]);
  assert.equal(await status(opOf("action-busy")), null);
  const other = await status("op-other");
  assert.deepEqual([other.operation.state, other.settlement.settled], ["registered", false]);
  assert.equal((await itemDoc("alice", "item-a")).continuation.opId, "op-other");
  // Once the other operation is cancelled and settled, the same action completes.
  assert.equal((await core.cancelContinuation({ client: client(), opId: "op-other" })).outcome, "cancelled");
  const done = await transfer("action-busy");
  assert.equal(done.status, "complete", JSON.stringify(done));
  await assertTransferred("action-busy");
  // Carol holds only the other operation's cancelled (hidden) destination.
  assert.deepEqual((await itemsOf("carol")).map((i: any) => core.isHiddenDestination(i)), [true]);
});

test("another operation that takes the source after this transfer's C0 is never touched; this one is refused cleanly", async () => {
  await userItem("item-a");
  const race = { after: async (s: string) => {
    if (s !== "C0") return;
    await assert.rejects(core.runContinuation({
      client: client(), opId: "op-race", source: { uid: "alice", itemId: "item-a" },
      action: { kind: "transfer", recipient: { kind: "user", uid: "carol", installation: "graffiticode" } },
      respondent: { uid: "alice", accessToken: accessToken("alice") }, freePlanUid: TRIAL_UID, readTask: readerFor("alice"),
      hooks: { after: (t: string) => { if (t === "C1") throw new Crash(t); } },
    }), Crash);
  } };
  const out = await transfer("action-race", { hooks: race });
  assert.deepEqual([out.item.outcome, out.item.reason], ["refused", "item-locked"]);
  // This transfer's own operation was finished; the other one is exactly as it was.
  const mine = await status(opOf("action-race"));
  assert.deepEqual([mine.operation.state, mine.settlement.settled], ["cancelled", true]);
  const other = await status("op-race");
  assert.deepEqual([other.operation.state, other.settlement.settled], ["registered", false]);
  assert.equal((await itemDoc("alice", "item-a")).continuation.opId, "op-race");
  assert.equal((await itemsOf("bob")).length, 0);
});

// --- credentials --------------------------------------------------------------------

test("credential failures leave the transfer pending; renewed credentials complete the same registration", async () => {
  await userItem("item-a");
  const first = await transfer("action-r", { token: "auth-unavailable" });
  assert.deepEqual([first.status, first.item.outcome, first.item.lastError], ["incomplete", "pending", "respondent-credential-unavailable"]);
  const forged = await transfer("action-r", { token: "forged" });
  assert.deepEqual([forged.status, forged.error, forged.item.outcome], ["incomplete", "respondent-credential-invalid", "pending"]);
  assert.equal(await status(opOf("action-r")), null);
  const registration = (await core.readTransfer("action-r")).registration;
  const renewed = await transfer("action-r", { token: accessToken("alice") });
  assert.equal(renewed.status, "complete");
  assert.deepEqual((await core.readTransfer("action-r")).registration, registration);
  await assertTransferred("action-r");
});

test("a service-identity rejection at any step after C0 stops the attempt and leaves the operation resumable", async () => {
  for (const route of ["prepare", "ack-finalized", "activate", "ack-settled"]) {
    await reset();
    await userItem("item-a");
    const actionId = `action-id-${route}`;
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
    const first = await transfer(actionId, { c: once });
    assert.ok(rejected, route);
    assert.deepEqual([first.status, first.error, first.item.outcome], ["incomplete", "continuation-caller-invalid", "pending"], route);
    const st = await status(opOf(actionId));
    assert.notEqual(st.operation.state, "cancelled", route);
    assert.equal(st.settlement.settled, false, route);
    assert.equal((await transfer(actionId)).status, "complete", route);
    await assertTransferred(actionId);
  }
});

// --- sources and principals that aren't supported ----------------------------------------

test("unsupported or unresolved sources are refused with nothing registered at the api and no session drawn or initialized", async () => {
  await userItem("item-h", { session: "item-elsewhere", foldWith: "item-elsewhere" }); // a historical copy
  await userItem("item-n", { session: null, src: SESSIONLESS }); // never had a session
  await userItem("item-s", { src: SESSIONLESS }); // a sessionless program with a stale session field
  await userItem("item-l", { lang: "0175", taskLang: "0182" }); // relabelled
  await ref("alice", "item-0").set({ id: "item-0", lang: "0182", taskId: null, respondentSession: "item-0" }); // no program
  const cases: Array<[string, string, string | undefined]> = [
    ["item-h", "not-session-source", "item-elsewhere"],
    ["item-n", "not-session-source", undefined],
    ["item-s", "not-session-source", "item-s"],
    ["item-l", "language-mismatch", "item-l"],
    ["item-0", "no-program", "item-0"],
  ];
  for (const [item, reason, session] of cases) {
    const actionId = `action-u-${item}`;
    const out = await transfer(actionId, { item });
    assert.deepEqual([out.status, out.item.outcome, out.item.reason], ["complete", "refused", reason], item);
    assert.equal((await core.readTransfer(actionId)).registration.refusal, reason, item);
    await assertUntouched(actionId, item, session);
    // Terminal: a retry answers the same.
    assert.deepEqual(await transfer(actionId, { item }), out, item);
  }
  assert.equal((await itemsOf("bob")).length, 0);
});

test("not registered: an ordinary item, unreadable evidence (pending, then resumable), an item that isn't the sender's", async () => {
  await userItem("item-p", { lang: "0175" });
  assert.deepEqual(await transfer("action-p", { item: "item-p" }), { status: "refused", reason: "transfer-not-applicable" });
  await userItem("item-a");
  assert.deepEqual(await transfer("action-e", { reader: () => Promise.reject(new Error("api unavailable")) }), { status: "pending", reason: "evidence-unavailable" });
  assert.equal(await core.readTransfer("action-e"), null);
  assert.equal((await transfer("action-e")).status, "complete");
  await userItem("item-x", { uid: "carol" });
  assert.deepEqual(await transfer("action-x", { item: "item-x" }), { status: "refused", reason: "unknown-item" });
  await userItem("item-d", { extra: { continuation: { state: "pending", opId: "op", namespace: "production" } } });
  assert.deepEqual(await transfer("action-d", { item: "item-d" }), { status: "refused", reason: "unknown-item" });
  for (const a of ["action-p", "action-x", "action-d"]) assert.equal(await core.readTransfer(a), null, a);
  assert.equal((await itemDoc("carol", "item-x")).continuation, undefined);
});

test("full user principals only: no trial or workspace sender, no system, unknown or self recipient; nothing registered", async () => {
  await userItem("item-a");
  await userItem("item-t", { uid: TRIAL_UID });
  const cases: Array<[any, string]> = [
    [{ by: TRIAL_UID, item: "item-t" }, "transfer-needs-user"],
    [{ workspace: "ws-a" }, "transfer-needs-user"],
    [{ to: TRIAL_UID }, "recipient-unsupported"],
    [{ to: "alice" }, "transfer-request-invalid"],
    [{ to: "nobody" }, "recipient-unknown"],
    [{ to: "a/b" }, "transfer-request-invalid"],
  ];
  for (const [opts, reason] of cases) {
    const actionId = `action-pr-${reason}-${JSON.stringify(opts)}`;
    assert.deepEqual(await transfer(actionId, opts), { status: "refused", reason }, JSON.stringify(opts));
    assert.equal(await core.readTransfer(actionId), null);
  }
  await assertUntouched("x", "item-a", "item-a");
  assert.equal((await itemDoc(TRIAL_UID, "item-t")).continuation, undefined);
  delete process.env.RESPONDENT_SESSIONS;
  assert.deepEqual(await transfer("action-off"), { status: "refused", reason: "respondent-sessions-off" });
  assert.equal(await core.readTransfer("action-off"), null);
});

// --- recovery and later transfers ---------------------------------------------------

test("recovery finishes a transfer on its own; the transfer records it, and the outcome survives a later transfer", async () => {
  await userItem("item-a");
  await assert.rejects(transfer("action-x", { hooks: { after: (s: string) => { if (s === "C3a") throw new Crash(s); } } }), Crash);
  const pass = await core.runRecoveryPass({ recoveryClient: recoveryClient(), consoleClient: client(), now: () => Date.now() + 16 * 60_000 });
  assert.equal(pass.operations.find((o: any) => o.opId === opOf("action-x")).result, "settled");
  const out = await transfer("action-x");
  assert.equal(out.status, "complete");
  const D = (await assertTransferred("action-x")).id;
  assert.equal(out.item.destination, D);
  // Bob reads it (its task is posted under him), then transfers it on to carol.
  assert.ok((await core.getItem({ auth: { uid: "bob", token: userToken("bob") }, id: D })).taskId);
  const onward = await transfer("action-y", { by: "bob", item: D, to: "carol" });
  assert.equal(onward.status, "complete", JSON.stringify(onward));
  await assertTransferred("action-y", { item: D, from: "bob", to: "carol" });
  // The first transfer's record is unchanged.
  assert.deepEqual(await transfer("action-x"), out);
  assert.equal((await core.readTransfer("action-x")).outcome.destination, D);
});

// --- review regressions (e04029bd) ---------------------------------------------------

test("a recipient deleted during registration's preflight: nothing is registered or created", async () => {
  await userItem("item-a");
  const reader = async (taskId: string) => {
    const head = await readerFor("alice")(taskId);
    await h.db.doc("users/bob").delete();
    return head;
  };
  assert.deepEqual(await transfer("action-rd", { reader }), { status: "refused", reason: "recipient-unknown" });
  assert.equal(await core.readTransfer("action-rd"), null);
  await assertUntouched("action-rd", "item-a", "item-a");
  assert.equal((await itemsOf("bob")).length, 0);
});

test("a recipient deleted just after C0: C1 refuses, and only this request's operation is finished", async () => {
  await userItem("item-a");
  const hooks = { after: async (s: string) => { if (s === "C0") await h.db.doc("users/bob").delete(); } };
  const out = await transfer("action-r0", { hooks });
  assert.deepEqual([out.status, out.item.outcome, out.item.reason], ["complete", "refused", "recipient-unknown"]);
  const st = await status(opOf("action-r0"));
  assert.deepEqual([st.operation.state, st.settlement.settled], ["cancelled", true]);
  assert.equal((await itemsOf("bob")).length, 0);
  assert.equal((await itemDoc("alice", "item-a")).continuation, undefined);
  assert.deepEqual(await transfer("action-r0"), out);
});

test("an operation settled before its outcome was recorded is reconciled by replay, even while a later transfer holds the source", async () => {
  await userItem("item-a");
  // Action 1: the source is revised after registration, so C1 refuses it and the operation is
  // cancelled and settled; the run crashes before the outcome is recorded.
  const registered = async () => {
    const revised = h.addTask({ lang: "0182", code: await fold("item-a", 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["libraries"]]]..') });
    await ref("alice", "item-a").update({ taskId: revised, contentRevision: 1 });
  };
  await assert.rejects(transfer("action-s1", { hooks: { registered, after: (s: string) => { if (s === "settled") throw new Crash(s); } } }), Crash);
  assert.equal((await core.readTransfer("action-s1")).outcome.outcome, "pending");
  assert.equal((await status(opOf("action-s1"))).settlement.settled, true);
  // Action 2, to carol, takes the source and stops after C1.
  await assert.rejects(transfer("action-s2", { to: "carol", hooks: { after: (s: string) => { if (s === "C1") throw new Crash(s); } } }), Crash);
  assert.equal((await itemDoc("alice", "item-a")).continuation.opId, opOf("action-s2"));
  // Retrying action 1 records its settled cancellation; it doesn't wait on action 2.
  const out = await transfer("action-s1");
  assert.equal(out.status, "complete", JSON.stringify(out));
  assert.equal(out.item.outcome, "cancelled");
  assert.deepEqual(await transfer("action-s1"), out);
  // Action 2 is exactly as it was, and finishes on its own.
  const other = await status(opOf("action-s2"));
  assert.deepEqual([other.operation.state, other.settlement.settled], ["registered", false]);
  assert.equal((await itemDoc("alice", "item-a")).continuation.opId, opOf("action-s2"));
  assert.equal((await transfer("action-s2", { to: "carol" })).status, "complete");
  await assertTransferred("action-s2", { to: "carol" });
});
