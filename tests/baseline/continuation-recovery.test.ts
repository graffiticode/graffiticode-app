// The continuation recovery runner (core/src/continuation-recovery.ts) against the
// graffiticode api's REAL continuation routes and store from the pinned snapshot (c4-api.ts),
// the api and the console each in their own demo project on the loopback emulator. Only
// Google's ID-token verifier and the auth service's token check are stubbed.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { startC4Api, accessToken, serviceToken, AUDIENCE, CONSOLE_SA, RECOVERY_SA, type C4Api } from "./c4-api";

let h: Harness;
let api: C4Api;
let core: any;
let parseCode: any;
// The api store's clock: null is real time.
let apiNow: number | null = null;

const INSTALLATION = "graffiticode";
const user = (uid: string) => ({ kind: "user", uid, installation: INSTALLATION });
const CANARY_S = "canary-session-item";
const MIN = 60_000;

before(async () => {
  h = await start();
  api = await startC4Api({ freePlanUid: TRIAL_UID, canarySessions: [CANARY_S], canaryPrincipals: [user("canary-a"), user("canary-b")], now: () => apiNow ?? Date.now() });
  core = {
    ...(await import("@graffiticode-app/core/items")),
    ...(await import("@graffiticode-app/core/respondent-session")),
    ...(await import("@graffiticode-app/core/continuation-console")),
    ...(await import("@graffiticode-app/core/continuation-client")),
    ...(await import("@graffiticode-app/core/continuation-driver")),
    ...(await import("@graffiticode-app/core/continuation-locks")),
    ...(await import("@graffiticode-app/core/continuation-recovery")),
  };
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
});
after(async () => { await api?.stop(); await h?.stop(); });
beforeEach(async () => {
  apiNow = null;
  await h.resetFirestore(); await seedRecipients();
  await api.reset();
  await api.setBarrier("production", "open");
  process.env.RESPONDENT_SESSIONS = "on";
});
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

// --- fixtures -----------------------------------------------------------------

const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["parks"]]]..';
const fold = async (itemId: string) => {
  const r = await parseCode({ lang: "0182", src: PROGRAM, publicValues: { itemId } });
  assert.equal(r.errors, null, JSON.stringify(r.errors));
  return JSON.parse(r.code);
};
const ref = (uid: string, id: string) => h.db.doc(`users/${uid}/items/${id}`);
const itemDoc = async (uid: string, id: string) => (await ref(uid, id).get()).data() ?? null;
const seedSource = async (S: string, uid = "alice") => {
  const code = await fold(S);
  await ref(uid, S).set({ id: S, name: "civic", lang: "0182", mark: 1, help: "[]", isPublic: false, client: "console", upstreamLangs: [], created: 1, updated: 1, taskId: h.addTask({ lang: "0182", code }), code, respondentSession: S });
};

type Sent = { path: string; body: any };
const spied = (email: string) => {
  const sent: Sent[] = [];
  const client = core.buildContinuationClient({
    audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(email, a),
    fetch: async (url: string, init: any) => {
      sent.push({ path: url.slice(url.lastIndexOf("/") + 1), body: JSON.parse(init.body) });
      const res = await fetch(url, init);
      const text = await res.text();
      return { status: res.status, text: async () => text };
    },
  });
  return { client, sent };
};
const consoleClient = () => spied(CONSOLE_SA).client;

class Crash extends Error {}
const transfer = (opId: string, S: string, { crashAfter, from = "alice", to = "bob" }: { crashAfter?: string; from?: string; to?: string } = {}) => core.runContinuation({
  client: consoleClient(), opId, source: { uid: from, itemId: S }, action: { kind: "transfer", recipient: user(to) },
  respondent: { uid: from, accessToken: accessToken(from) }, freePlanUid: TRIAL_UID,
  readTask: (taskId: string) => core.taskHead(taskId, { uid: from, token: userToken(from) }),
  hooks: { after: (s: string) => { if (s === crashAfter) throw new Crash(s); } },
});
// An operation left after `step` by a crashed client.
const leftAfter = async (opId: string, S: string, step: string, opts: any = {}) => {
  await seedSource(S, opts.from);
  await assert.rejects(transfer(opId, S, { ...opts, crashAfter: step }), Crash);
};

// A pass with both role clients, everything old enough unless `now` says otherwise.
const pass = (over: Record<string, unknown> = {}) => {
  const recovery = spied(RECOVERY_SA);
  const cons = spied(CONSOLE_SA);
  return {
    recovery, cons,
    run: () => core.runRecoveryPass({ recoveryClient: recovery.client, consoleClient: cons.client, now: () => Date.now() + 16 * MIN, ...over }),
  };
};
const runPass = (over: Record<string, unknown> = {}) => pass(over).run();

const status = async (opId: string) => {
  try { return await api.store.status({ opId }); } catch (e: any) { if (e.code === "unknown-operation") return null; throw e; }
};
const consoleOp = async (opId: string, ns = "production") => (await core.consoleOpRef(ns, opId).get()).data() ?? null;
const bindingOf = async (S: string, ns = "") => (await api.db.collection(`${ns}respondent-bindings`).get()).docs.map(d => d.data()).find(b => b.session === S) ?? null;

const assertFinished = async (opId: string, S: string, expected: "completed" | "cancelled", { from = "alice", to = "bob", ns = "production" } = {}) => {
  const st = await status(opId);
  assert.equal(st.operation.state, expected, opId);
  assert.equal(st.operation.namespace, ns);
  assert.deepEqual([st.settlement.settled, st.settlement.outcome], [true, expected], opId);
  const cop = await consoleOp(opId, ns);
  const x = await itemDoc(from, S);
  const t = await itemDoc(to, st.operation.destination);
  const b = await bindingOf(S, ns === "canary" ? "canary-" : "");
  if (expected === "completed") {
    assert.equal(cop.state, "completed");
    assert.equal(x.continuation.state, "read-only");
    assert.equal(t.continuation, undefined);
    assert.equal(b.active.revision, 1);
  } else {
    assert.equal(cop.state, "cancelled");
    assert.equal(x.continuation, undefined);
    if (t) assert.equal(t.continuation.state, "cancelled");
    assert.equal(b?.active ?? null, null);
    assert.equal(b?.prepared ?? null, null);
  }
};
const reportOf = (result: any, opId: string) => result.operations.find((o: any) => o.opId === opId);

// --- roles --------------------------------------------------------------------------

test("roles: the recovery identity can't acknowledge, register or cancel unguarded; the runner keeps each client to its role", async () => {
  await leftAfter("op-role", "item-role", "C3");
  const raw = spied(RECOVERY_SA).client;
  const ns = { opId: "op-role", namespace: "production" };
  const view = (await status("op-role")).operation;
  await assert.rejects(raw.ackFinalized({ ...ns, revision: 1, destination: view.destination, source: "item-role" }), (e: any) => e.reason === "continuation-role-not-allowed");
  await assert.rejects(raw.ackSettled({ ...ns, outcome: "completed" }), (e: any) => e.reason === "continuation-role-not-allowed");
  await assert.rejects(raw.prepare(ns), (e: any) => e.reason === "continuation-role-not-allowed");
  await assert.rejects(raw.register({ opId: "op-new", session: "item-x", source: "item-x", sourceVersion: 0, expectedRevision: 0, proof: { kind: "transfer" }, recipient: user("bob") }, { accessToken: accessToken("alice") }), (e: any) => e.reason === "continuation-role-not-allowed");
  await assert.rejects(raw.cancel({ ...ns, reason: "abandoned" }), (e: any) => e.reason === "recovery-cancel-unguarded");
  await assert.rejects(raw.cancel({ ...ns, reason: "abandoned", ifPhase: { state: "prepared", ackFinalized: true } }), (e: any) => e.reason === "recovery-roll-forward-only");
  // The runner's own guard refuses an acknowledged phase before sending anything.
  const guarded = spied(RECOVERY_SA);
  assert.throws(() => core.recoveryRole(guarded.client).cancelAbandoned({ ...ns, ifPhase: { state: "prepared", ackFinalized: true } }), (e: any) => e.reason === "recovery-roll-forward-only");
  assert.equal(guarded.sent.length, 0);
  assert.equal(core.recoveryRole(guarded.client).cancel, undefined);
  assert.equal(core.consoleAckRole(guarded.client).cancel, undefined);
  assert.equal((await status("op-role")).operation.state, "prepared");
  // A pass over several phases: each client called only for its role's routes.
  await leftAfter("op-role2", "item-role2", "C1");
  await leftAfter("op-role3", "item-role3", "C4");
  const p = pass();
  await p.run();
  assert.ok(p.recovery.sent.every(s => ["unsettled", "status", "activate", "cancel"].includes(s.path)), JSON.stringify(p.recovery.sent.map(s => s.path)));
  assert.ok(p.recovery.sent.filter(s => s.path === "cancel").every(s => s.body.reason === "abandoned" && s.body.ifPhase), "every cancel is guarded");
  assert.ok(p.recovery.sent.some(s => s.path === "cancel"));
  assert.ok(p.cons.sent.every(s => ["ack-finalized", "ack-settled"].includes(s.path)), JSON.stringify(p.cons.sent.map(s => s.path)));
  await assertFinished("op-role", "item-role", "completed");
  await assertFinished("op-role2", "item-role2", "cancelled");
  await assertFinished("op-role3", "item-role3", "completed");
});

// --- the rows ------------------------------------------------------------------------

test("every phase a client can leave behind is finished by the rows, then left alone", async () => {
  const expected: Record<string, ["completed" | "cancelled", string[]]> = {
    C0: ["cancelled", ["cancel", "cleanup", "settle"]],
    C1: ["cancelled", ["cancel", "cleanup", "settle"]],
    C2: ["cancelled", ["cancel", "cleanup", "settle"]],
    C3: ["completed", ["C3a", "C4", "C5", "settle"]],
    C3a: ["completed", ["C4", "C5", "settle"]],
    C4: ["completed", ["C5", "settle"]],
    C5: ["completed", ["settle"]],
  };
  for (const step of Object.keys(expected)) await leftAfter(`op-${step}`, `item-${step}`, step);
  const result = await runPass();
  assert.equal(result.incomplete, false);
  for (const [step, [outcome, actions]] of Object.entries(expected)) {
    const r = reportOf(result, `op-${step}`);
    assert.deepEqual([r.result, r.actions], ["settled", actions], step);
    await assertFinished(`op-${step}`, `item-${step}`, outcome);
  }
  assert.equal(reportOf(result, "op-C0").found.join(), "unsettled");
  assert.ok(reportOf(result, "op-C1").found.includes("console-op"));
  // Nothing left: a second pass finds nothing and writes nothing.
  const again = await runPass();
  assert.deepEqual([again.operations, again.orphans, again.incomplete], [[], [], false]);
});

test("threshold: an operation is looked at only once created at or before now − 15 minutes", async () => {
  const T0 = 1_900_000_000_000;
  apiNow = T0;
  await leftAfter("op-th", "item-th", "C1");
  apiNow = null;
  const young = await runPass({ now: () => T0 + core.THRESHOLD_MS - 1 });
  assert.deepEqual(young.operations.map((o: any) => [o.opId, o.result, o.actions.length]), [["op-th", "young", 0]]);
  assert.equal((await status("op-th")).operation.state, "registered");
  assert.equal((await itemDoc("alice", "item-th")).continuation.state, "continuing", "no lock expires by time");
  const due = await runPass({ now: () => T0 + core.THRESHOLD_MS });
  assert.equal(reportOf(due, "op-th").result, "settled");
  await assertFinished("op-th", "item-th", "cancelled");
  assert.equal(core.INTERVAL_MS, 5 * MIN);
});

// --- discovery: pages, bounds, cursors ----------------------------------------------------

test("bounded passes: limits stop a pass with cursors, and the next pass resumes there", async () => {
  for (let i = 0; i < 5; i++) await leftAfter(`op-b${i}`, `item-b${i}`, "C0");
  let cursors: any = undefined;
  const seen: string[] = [];
  let passes = 0;
  do {
    const r = await runPass({ limits: { pages: 1, pageSize: 2 }, cursors });
    assert.ok(r.operations.length <= 2);
    seen.push(...r.operations.map((o: any) => o.opId));
    cursors = r.cursors;
    passes++;
    if (r.incomplete) assert.ok(r.cursors.unsettled.production);
    else break;
  } while (passes < 10);
  assert.deepEqual(seen.sort(), ["op-b0", "op-b1", "op-b2", "op-b3", "op-b4"]);
  assert.ok(passes >= 3);
  for (let i = 0; i < 5; i++) await assertFinished(`op-b${i}`, `item-b${i}`, "cancelled");
  // The operation limit bounds the cross-check too.
  for (let i = 0; i < 3; i++) await leftAfter(`op-o${i}`, `item-o${i}`, "C1");
  const one = await runPass({ limits: { operations: 1 } });
  assert.equal(one.operations.length, 1);
  assert.equal(one.incomplete, true);
});

test("discovery follows the api's cursor through pages with nothing eligible", async () => {
  const T0 = 1_900_000_000_000;
  apiNow = T0 + 10 * MIN; // young at the pass's time
  for (let i = 0; i < 4; i++) await leftAfter(`op-y${i}`, `item-y${i}`, "C0");
  apiNow = T0; // old
  await leftAfter("op-old", "item-old", "C0");
  apiNow = null;
  const p = pass({ now: () => T0 + core.THRESHOLD_MS, limits: { pageSize: 1, pages: 10 } });
  const r = await p.run();
  assert.deepEqual(r.operations.map((o: any) => o.opId), ["op-old"]);
  assert.equal(r.incomplete, false);
  assert.ok(p.recovery.sent.filter(s => s.path === "unsettled").length >= 2, "it read past empty pages");
  for (let i = 0; i < 4; i++) assert.equal((await status(`op-y${i}`)).operation.state, "registered");
});

// --- what isn't resolvable is reported, never guessed ------------------------------------------

test("orphans and unverifiable state are reported, and nothing is released", async () => {
  // A lock and a console operation the api doesn't know, and a malformed lock.
  await seedSource("item-ghost");
  await ref("alice", "item-ghost").update({ continuation: { state: "continuing", opId: "op-ghost", namespace: "production" } });
  await core.consoleOpRef("production", "op-ghost2").set({ opId: "op-ghost2", namespace: "production", state: "allocated" });
  await seedSource("item-bad");
  await ref("alice", "item-bad").update({ continuation: { state: "pending" } });
  // A console operation filed under canary for an api operation recorded in production.
  await leftAfter("op-ns", "item-ns", "C1");
  await core.consoleOpRef("canary", "op-ns").set(await consoleOp("op-ns"));
  // The api completed, the console record lost: no unlock is guessed.
  await leftAfter("op-lost", "item-lost", "C4");
  await core.consoleOpRef("production", "op-lost").delete();
  const D = (await status("op-lost")).operation.destination;

  const r = await runPass();
  const orphanKeys = r.orphans.map((o: any) => `${o.kind}:${o.opId}:${o.problem}`).sort();
  assert.deepEqual(orphanKeys, ["console-op:op-ghost2:missing-operation", "item:null:malformed lock", "item:op-ghost:missing-operation"]);
  assert.deepEqual((await itemDoc("alice", "item-ghost")).continuation, { state: "continuing", opId: "op-ghost", namespace: "production" });
  assert.equal((await consoleOp("op-ghost2")).state, "allocated");
  assert.deepEqual((await itemDoc("alice", "item-bad")).continuation, { state: "pending" });
  const mismatch = r.operations.find((o: any) => o.opId === "op-ns" && o.namespace === "canary");
  assert.deepEqual([mismatch.result, mismatch.actions], ["reported", []]);
  assert.match(mismatch.problem, /namespace-mismatch/);
  assert.equal((await consoleOp("op-ns", "canary")).state, "allocated");
  const lost = reportOf(r, "op-lost");
  assert.deepEqual([lost.result, lost.problem], ["reported", "api completed, console missing"]);
  assert.equal((await itemDoc("bob", D)).continuation.state, "finalizing");
  assert.equal((await status("op-lost")).settlement.settled, false);
});

test("namespaces: a canary operation is recovered only in the canary records", async () => {
  await api.setBarrier("canary", "open");
  await leftAfter("op-cn", CANARY_S, "C1", { from: "canary-a", to: "canary-b" });
  assert.equal((await status("op-cn")).operation.namespace, "canary");
  const productionOnly = await runPass({ namespaces: ["production"] });
  assert.deepEqual(productionOnly.operations, []);
  assert.equal((await status("op-cn")).operation.state, "registered");
  const both = await runPass();
  assert.equal(reportOf(both, "op-cn").namespace, "canary");
  await assertFinished("op-cn", CANARY_S, "cancelled", { from: "canary-a", to: "canary-b", ns: "canary" });
  assert.equal(await consoleOp("op-cn", "production"), null);
});

// --- crashes, replay, stale cancellation, races ---------------------------------------------

test("a runner that crashes after any action is finished by the next pass, which a third finds done", async () => {
  const cases: Array<[string, string]> = [["cleanup", "C1"], ["settle", "C1"], ["cancel", "C2"], ["C3a", "C3"], ["C4", "C3a"], ["C5", "C4"]];
  for (const [action, step] of cases) {
    await leftAfter(`op-rc-${action}`, `item-rc-${action}`, step);
    await assert.rejects(runPass({ hooks: { after: (a: string) => { if (a === action) throw new Crash(a); } } }), Crash, action);
    // The next pass finishes it (or finds it settled already, when the crash came after the
    // settled acknowledgement committed).
    const second = await runPass();
    assert.ok(["settled", undefined].includes(reportOf(second, `op-rc-${action}`)?.result), action);
    await assertFinished(`op-rc-${action}`, `item-rc-${action}`, ["C2", "C1"].includes(step) ? "cancelled" : "completed");
    assert.deepEqual((await runPass()).operations, [], action);
  }
});

test("a stale cancellation: the client advanced the phase meanwhile, so the runner rolls forward instead", async () => {
  await leftAfter("op-stale", "item-stale", "C2");
  const r = await runPass({ hooks: { before: async (a: string) => {
    // The client resumes between the runner's read and its guarded cancel: C3 and C3a commit.
    if (a === "cancel") await assert.rejects(transfer("op-stale", "item-stale", { crashAfter: "C3a" }), Crash);
  } } });
  const rep = reportOf(r, "op-stale");
  assert.deepEqual(rep.actions, ["cancel:refused:phase-advanced", "C4", "C5", "settle"]);
  await assertFinished("op-stale", "item-stale", "completed");
});

test("races: the runner and a resuming client finish every phase consistently", async () => {
  for (const step of ["C0", "C1", "C2", "C3", "C3a", "C4", "C5"]) {
    await leftAfter(`op-race-${step}`, `item-race-${step}`, step);
    await Promise.allSettled([runPass(), transfer(`op-race-${step}`, `item-race-${step}`)]);
    // Whatever lost its race (a temporary conflict, a refused late step) is finished now.
    await runPass();
    const state = (await status(`op-race-${step}`)).operation.state;
    await assertFinished(`op-race-${step}`, `item-race-${step}`, state);
  }
  assert.deepEqual((await runPass()).operations, []);
});

test("the console cross-check pages too: its cursors resume item and console-operation scans", async () => {
  for (let i = 0; i < 3; i++) {
    await seedSource(`item-g${i}`);
    await ref("alice", `item-g${i}`).update({ continuation: { state: "pending", opId: `op-gi${i}`, namespace: "production" } });
  }
  for (let i = 0; i < 2; i++) await core.consoleOpRef("production", `op-gc${i}`).set({ opId: `op-gc${i}`, namespace: "production", state: "finalized" });
  let cursors: any = undefined;
  const orphans: string[] = [];
  for (let passes = 0; passes < 10; passes++) {
    const r = await runPass({ limits: { scan: 1 }, cursors });
    orphans.push(...r.orphans.map((o: any) => o.opId));
    cursors = r.cursors;
    if (!r.incomplete) break;
    assert.ok(r.cursors.items || r.cursors.consoleOps.production);
  }
  assert.deepEqual(orphans.sort(), ["op-gc0", "op-gc1", "op-gi0", "op-gi1", "op-gi2"]);
  // Reported, never released.
  for (let i = 0; i < 3; i++) assert.equal((await itemDoc("alice", `item-g${i}`)).continuation.state, "pending");
});

// --- review regressions (27e9a219) ---------------------------------------------------------

test("C3a and C4 only for a console record that is this operation: a mismatched destination is reported, nothing published", async () => {
  await leftAfter("op-mm", "item-mm", "C3");
  const cop = await consoleOp("op-mm");
  await core.consoleOpRef("production", "op-mm").update({ destination: { ...cop.destination, itemId: "elsewhere" } });
  const r = await runPass();
  const rep = reportOf(r, "op-mm");
  assert.equal(rep.result, "reported");
  assert.deepEqual(rep.actions, []);
  const st = await status("op-mm");
  assert.equal(st.operation.state, "prepared");
  assert.equal(st.operation.ack.finalized, undefined);
  assert.equal((await bindingOf("item-mm"))?.active ?? null, null);
  // The same for a record whose session differs, after the acknowledgement: no C4.
  await leftAfter("op-mm2", "item-mm2", "C3a");
  await core.consoleOpRef("production", "op-mm2").update({ session: "another-session" });
  const r2 = await runPass();
  assert.deepEqual([reportOf(r2, "op-mm2").result, reportOf(r2, "op-mm2").actions], ["reported", []]);
  assert.equal((await status("op-mm2")).operation.state, "prepared");
});

test("a later, valid transfer doesn't keep an earlier completed operation from settling", async () => {
  await leftAfter("op-e1", "item-e1", "C5");
  const D = (await status("op-e1")).operation.destination;
  // Bob opens the destination (its task is posted) and transfers it on.
  assert.ok((await core.getItem({ auth: { uid: "bob", token: userToken("bob") }, id: D })).taskId);
  assert.equal((await transfer("op-e2", D, { from: "bob", to: "carol" })).outcome, "completed");
  assert.equal((await itemDoc("bob", D)).continuation.state, "read-only");
  const r = await runPass();
  assert.deepEqual([reportOf(r, "op-e1").result, reportOf(r, "op-e1").actions], ["settled", ["settle"]]);
  assert.deepEqual((await status("op-e1")).settlement.outcome, "completed");
});

test("work a pass can't finish stays pending: out of steps, or a temporary failure", async () => {
  await leftAfter("op-st", "item-st", "C3a");
  let cursors: any = undefined;
  const actions: string[] = [];
  let passes = 0;
  for (; passes < 10; passes++) {
    const r = await runPass({ limits: { stepsPerOperation: 1 }, cursors });
    actions.push(...(reportOf(r, "op-st")?.actions ?? []));
    cursors = r.cursors;
    if (!r.incomplete) break;
    assert.deepEqual(r.cursors.pending, [{ namespace: "production", opId: "op-st" }]);
  }
  assert.deepEqual(actions, ["C4", "C5", "settle"]);
  assert.ok(passes >= 2);
  await assertFinished("op-st", "item-st", "completed");
  // A status read that fails once: pending, even though discovery finished.
  await leftAfter("op-tf", "item-tf", "C1");
  let failed = false;
  const flaky = core.buildContinuationClient({
    audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(RECOVERY_SA, a),
    fetch: async (url: string, init: any) => {
      if (url.endsWith("/status") && !failed) { failed = true; throw new Error("ECONNRESET"); }
      const res = await fetch(url, init);
      const text = await res.text();
      return { status: res.status, text: async () => text };
    },
  });
  const first = await core.runRecoveryPass({ recoveryClient: flaky, consoleClient: consoleClient(), now: () => Date.now() + 16 * MIN });
  assert.equal(first.incomplete, true);
  assert.deepEqual(first.cursors.pending, [{ namespace: "production", opId: "op-tf" }]);
  assert.equal(first.cursors.unsettled.production, null);
  const second = await core.runRecoveryPass({ recoveryClient: flaky, consoleClient: consoleClient(), now: () => Date.now() + 16 * MIN, cursors: first.cursors });
  assert.deepEqual([reportOf(second, "op-tf").found, reportOf(second, "op-tf").result], [["pending"], "settled"]);
  assert.equal(second.incomplete, false);
  await assertFinished("op-tf", "item-tf", "cancelled");
});

test("a client that finishes between discovery and status is a healthy no-op, not a report", async () => {
  await leftAfter("op-cl", "item-cl", "C3");
  let resumed = false;
  const racing = core.buildContinuationClient({
    audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(RECOVERY_SA, a),
    fetch: async (url: string, init: any) => {
      // The client resumes and finishes, settlement included, just before the runner's first status.
      if (url.endsWith("/status") && !resumed) { resumed = true; assert.equal((await transfer("op-cl", "item-cl")).outcome, "completed"); }
      const res = await fetch(url, init);
      const text = await res.text();
      return { status: res.status, text: async () => text };
    },
  });
  const r = await core.runRecoveryPass({ recoveryClient: racing, consoleClient: consoleClient(), now: () => Date.now() + 16 * MIN });
  const rep = reportOf(r, "op-cl");
  assert.deepEqual([rep.result, rep.actions, rep.problem], ["settled", [], undefined]);
  assert.deepEqual(r.orphans, []);
  await assertFinished("op-cl", "item-cl", "completed");
});

// --- review regressions (77fb30c6) ---------------------------------------------------------

test("a lock with a malformed namespace blocks C3a and everything after it", async () => {
  await leftAfter("op-lk", "item-lk", "C3");
  const D = (await status("op-lk")).operation.destination;
  await ref("bob", D).update({ "continuation.namespace": "canry" });
  const r = await runPass();
  assert.deepEqual([reportOf(r, "op-lk").result, reportOf(r, "op-lk").actions], ["reported", []]);
  assert.ok(r.orphans.some((o: any) => o.problem === "malformed lock" && o.path.endsWith(D)));
  const st = await status("op-lk");
  assert.deepEqual([st.operation.state, st.operation.ack.finalized, st.settlement.settled], ["prepared", undefined, false]);
  assert.equal((await bindingOf("item-lk"))?.active ?? null, null);
});

test("a lost console record: the locks it held are reported, never acknowledged as cleaned up", async () => {
  await leftAfter("op-lost1", "item-lost1", "C1");
  const D = (await status("op-lost1")).operation.destination;
  await core.consoleOpRef("production", "op-lost1").delete();
  const r = await runPass();
  const rep = reportOf(r, "op-lost1");
  assert.equal(rep.result, "reported");
  assert.match(rep.problem, /locks of this operation without its console record/);
  assert.ok(!rep.actions.includes("settle") && !rep.actions.includes("cleanup"));
  assert.equal((await status("op-lost1")).settlement.settled, false);
  assert.equal((await itemDoc("alice", "item-lost1")).continuation.state, "continuing");
  assert.equal((await itemDoc("bob", D)).continuation.state, "pending");
  assert.equal(await consoleOp("op-lost1"), null);
});

test("a tombstone that isn't this operation's is reported at once, without retries", async () => {
  await leftAfter("op-tb", "item-tb", "C1");
  await assert.rejects(core.cancelContinuation({ client: consoleClient(), opId: "op-tb", hooks: { after: (s: string) => { if (s === "cancel") throw new Crash(s); } } }), Crash);
  await core.consoleOpRef("production", "op-tb").update({ state: "cancelled", session: "another-session" });
  const r = await runPass();
  assert.deepEqual([reportOf(r, "op-tb").result, reportOf(r, "op-tb").actions, reportOf(r, "op-tb").problem], ["reported", [], "console tombstone differs from the api's operation"]);
  assert.deepEqual(r.cursors.pending, []);
  assert.equal((await status("op-tb")).settlement.settled, false);
});

test("a client that finishes after the runner's status read and before its console read is still a healthy no-op", async () => {
  await leftAfter("op-late", "item-late", "C3");
  let raced = false;
  const racing = core.buildContinuationClient({
    audience: AUDIENCE, apiUrl: api.origin, identityToken: async (a: string) => serviceToken(RECOVERY_SA, a),
    fetch: async (url: string, init: any) => {
      const res = await fetch(url, init);
      const text = await res.text();
      // The runner holds the api's answer (prepared) while the client finishes everything.
      if (url.endsWith("/status") && !raced) { raced = true; assert.equal((await transfer("op-late", "item-late")).outcome, "completed"); }
      return { status: res.status, text: async () => text };
    },
  });
  const r = await core.runRecoveryPass({ recoveryClient: racing, consoleClient: consoleClient(), now: () => Date.now() + 16 * MIN });
  const rep = reportOf(r, "op-late");
  assert.deepEqual([rep.result, rep.actions, rep.problem], ["settled", [], undefined]);
  await assertFinished("op-late", "item-late", "completed");
});

// --- review regressions (9869eee3) ---------------------------------------------------------

test("without a console record, a cancelled lock on the SOURCE is unresolved: reported, never settled", async () => {
  await leftAfter("op-sx", "item-sx", "C1");
  const D = (await status("op-sx")).operation.destination;
  await core.consoleOpRef("production", "op-sx").delete();
  // The source carries this operation's lock in the destination's terminal state.
  await ref("alice", "item-sx").update({ continuation: { state: "cancelled", opId: "op-sx", namespace: "production" } });
  await ref("bob", D).update({ continuation: { state: "cancelled", opId: "op-sx", namespace: "production" } });
  const r = await runPass();
  const rep = reportOf(r, "op-sx");
  assert.equal(rep.result, "reported");
  assert.ok(!rep.actions.includes("settle"));
  assert.equal((await status("op-sx")).settlement.settled, false);
  assert.equal((await itemDoc("alice", "item-sx")).continuation.state, "cancelled");
});

test("the holder lookup is bounded: more holders than the scan limit is reported, not taken as absence", async () => {
  await leftAfter("op-hb", "item-hb", "C0");
  const D = (await status("op-hb")).operation.destination;
  // Six holders of the operation's item ids, under other owners, none locked by it.
  for (let i = 0; i < 3; i++) {
    await ref(`other-${i}`, "item-hb").set({ id: "item-hb", lang: "0182" });
    await ref(`other-${i}`, D).set({ id: D, lang: "0182" });
  }
  const r = await runPass({ limits: { scan: 2 } });
  const rep = reportOf(r, "op-hb");
  assert.equal(rep.result, "reported");
  assert.match(rep.problem, /holder lookup truncated at 2/);
  assert.ok(!rep.actions.includes("settle") && !rep.actions.includes("cleanup"));
  assert.equal((await status("op-hb")).settlement.settled, false);
  // Within the bound, the same lookup completes: absence verified, cleanup and settlement.
  for (let i = 0; i < 3; i++) { await ref(`other-${i}`, "item-hb").delete(); await ref(`other-${i}`, D).delete(); }
  const ok2 = await runPass({ limits: { scan: 2 } });
  assert.equal(reportOf(ok2, "op-hb").result, "settled");
});

// The users these tests continue responses to: a transfer's recipient must exist at C1.
async function seedRecipients() {
  await Promise.all(["alice", "bob", "carol", "canary-a", "canary-b"].map(uid => h.db.doc(`users/${uid}`).set({ uid }, { merge: true })));
}
