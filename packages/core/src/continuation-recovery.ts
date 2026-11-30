// The continuation recovery runner, one bounded pass per call (graffiticode repo:
// docs/c4-runtime-lifecycle.md §7, as selected 2026-11-27; the api half is
// packages/api/src/routes/continuations.js at 2d80020b). Nothing schedules it, wires it to a
// route or configures it yet: the caller supplies both clients and the clock.
//
// Two role-scoped clients, each limited here to what its role may do:
//   recovery  (the api's `recovery` caller role) discovery (unsettled), status, C4 activate, and
//             the GUARDED abandoned cancellation: `reason: "abandoned"` with the observed phase,
//             which the api rechecks in its transaction. There is no unguarded cancel here, and
//             no console-role cancellation to fall back to.
//   console   (the `console` role) only the console's own word about its store: C3a
//             ack-finalized and the settled acknowledgement, each sent only after the console
//             state it acknowledges is verified here.
// The runner never registers an operation, never touches a barrier, and never releases a lock
// because of time: time only decides which operations are old enough to look at.
//
// Discovery, per namespace (production and canary), bounded by `limits`:
//   1. the api's unsettled settlement records created at or before now − threshold, followed
//      page by page (a page may hold nothing eligible and still continue);
//   2. the console cross-check: unfinished console operations (`allocated`, `finalized`) and
//      items in a transient lock (`continuing`, `pending`, `finalizing`).
// Every candidate is resolved through the api's status before anything is done. An operation
// the api doesn't know, one recorded in another namespace than where it was found, a malformed
// lock, or a console state that doesn't fit the api's phase is REPORTED, and nothing is done for
// it: no authority is guessed and no lock is released.
//
// Then §7's rows, in order, first match wins, the api phase read first:
//   1 cancelled, cleanup not done (no tombstone, or a lock of this opId remains): cleanup
//   2 cancelled, cleanup done: the settled acknowledgement (cancelled)
//   3 completed, console not completed: C5 unlock (only from the console's `finalized`)
//   4 completed, console completed: the settled acknowledgement (completed)
//   5 prepared with ack.finalized: C4 activate (roll forward)
//   7 prepared without it, console finalized: resend C3a
//   9 registered, or prepared without the ack and the console not finalized: cancel, abandoned,
//     guarded by the observed phase
// After every action, and after any refusal (the phase moved, an acknowledgement refused), the
// operation is read again from the api and the rows start over.
//
// ACTIVATION PREREQUISITES (indexes; none is created here):
//   - a collection-group single-field index on `items` field `continuation.state` (ascending),
//     for the item cross-check (an `in` filter ordered by document id);
//   - a collection-group single-field index on `items` field `id` (C1's holder query, and the
//     respondent-authority route's);
//   - `continuation-ops` and `canary-continuation-ops` need only the automatic single-field
//     index on `state`; the api's unsettled query is the api's own.

import admin from "firebase-admin";
import { db } from "./db.js";
import { ContinuationCallError, type ContinuationClient, type Settlement } from "./continuation-client.js";
import { ContinuationRefused, cleanup, readConsoleOp, sameOperation, unlock, type ConsoleOp, type OperationView } from "./continuation-console.js";
import { CONTINUATION_FIELD, NAMESPACES, consoleOpRef, continuationOf, isNamespace, sha256, type Namespace } from "./continuation-locks.js";

export const THRESHOLD_MS = 15 * 60 * 1000;
// The selected interval, for whatever schedules passes; nothing here uses it.
export const INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_LIMITS = { pages: 10, pageSize: 100, scan: 200, operations: 50, stepsPerOperation: 12 };

const TRANSIENT_ITEM_STATES = ["continuing", "pending", "finalizing"];
const OP_LOCK_STATES = ["continuing", "read-only", "pending", "finalizing"];
const UNFINISHED_CONSOLE_STATES = ["allocated", "finalized"];
// The phases the recovery role may cancel as abandoned (the api's RECOVERY_CANCELLABLE).
const ABANDONABLE = [{ state: "registered", ackFinalized: false }, { state: "prepared", ackFinalized: false }];

// The recovery role: nothing else of the client is reachable through it.
export const recoveryRole = (client: ContinuationClient) => Object.freeze({
  status: client.status,
  unsettled: client.unsettled,
  activate: client.activate,
  cancelAbandoned: ({ opId, namespace, ifPhase }: { opId: string; namespace: string; ifPhase: { state: string; ackFinalized: boolean } }) => {
    if (!ifPhase || !ABANDONABLE.some(p => p.state === ifPhase.state && p.ackFinalized === ifPhase.ackFinalized)) {
      throw new ContinuationCallError("recovery-roll-forward-only", { message: "only an unacknowledged phase is abandoned" });
    }
    return client.cancel({ opId, namespace, reason: "abandoned", ifPhase });
  },
});
// The console role, for its acknowledgements only.
export const consoleAckRole = (client: ContinuationClient) => Object.freeze({
  ackFinalized: client.ackFinalized,
  ackSettled: client.ackSettled,
});

export type Limits = typeof DEFAULT_LIMITS;
export type Cursors = {
  unsettled: Partial<Record<Namespace, string | null>>;
  consoleOps: Partial<Record<Namespace, string | null>>;
  items: string | null;
  // Operations a pass found but couldn't finish (unavailable, or out of steps): the next pass
  // of the cycle takes them first, whatever the discovery cursors have passed.
  pending?: Array<{ namespace: Namespace; opId: string }>;
};
export type OperationReport = {
  namespace: Namespace;
  opId: string;
  found: string[];
  actions: string[];
  result: "settled" | "young" | "deferred" | "reported";
  problem?: string;
};
export type Orphan = { kind: "item" | "console-op"; namespace: string | null; opId: string | null; path: string; problem: string };
export type PassResult = { operations: OperationReport[]; orphans: Orphan[]; cursors: Cursors; incomplete: boolean };

class Report extends Error {
  constructor(readonly problem: string) {
    super(problem);
  }
}
// Not finished in this pass, for a reason the next pass may not meet.
class Deferred extends Error {
  constructor(readonly problem: string) {
    super(problem);
  }
}

const itemPath = (p: { uid: string; itemId: string }) => `users/${p.uid}/items/${p.itemId}`;
const lockOf = (item: any, opId: string) => {
  const lock = continuationOf(item);
  return lock && lock.opId === opId ? lock.state : null;
};

// The console's items of an operation, by its console record.
async function itemsOf(cop: ConsoleOp | null) {
  if (!cop?.source || !cop.destination) return { x: null, t: null };
  const [x, t] = await Promise.all([db().doc(itemPath(cop.source)).get(), db().doc(itemPath(cop.destination)).get()]);
  return { x: x.data() ?? null, t: t.data() ?? null };
}

// One operation through the rows.
async function recoverOne({ namespace, opId, recovery, acks, limits, cutoff, hooks, report }: {
  namespace: Namespace; opId: string; recovery: ReturnType<typeof recoveryRole>; acks: ReturnType<typeof consoleAckRole>;
  limits: Limits; cutoff: number; hooks: RecoveryHooks; report: OperationReport;
}) {
  const ref = { opId, namespace };
  let view: OperationView;
  let settlement: Settlement | null;
  const read = async () => {
    ({ operation: view, settlement } = await recovery.status({ opId }));
    if (view.namespace !== namespace) throw new Report(`namespace-mismatch: recorded ${view.namespace}`);
  };
  // An action; any refusal of it means the state moved: read again and start over.
  const act = async (name: string, fn: () => Promise<unknown>) => {
    await hooks.before?.(name, opId);
    try {
      await fn();
      report.actions.push(name);
      await hooks.after?.(name, opId);
    } catch (err) {
      // The api refused (it answered, below 500), or the guarded cancel found the phase moved
      // (`phase-advanced`, which the api answers as temporary): read again and start over.
      if (err instanceof ContinuationCallError && err.status !== null && (err.status < 500 || err.reason === "phase-advanced")) {
        report.actions.push(`${name}:refused:${err.reason}`);
        return;
      }
      // A local refusal (a role guard, a console step that doesn't fit): reported.
      if (err instanceof ContinuationRefused) throw new Report(`${name}: ${err.reason}`);
      if (err instanceof ContinuationCallError && err.status === null && !err.temporary) throw new Report(`${name}: ${err.reason}`);
      // Unavailable, or a reply that couldn't be trusted: left for the next pass.
      throw err;
    }
  };

  // The console's record must describe the api's operation exactly: namespace, session,
  // revision, source and destination (a tombstone written before C1 has no items).
  const sameIdentity = (cop: ConsoleOp, items = true) =>
    items ? sameOperation(cop, view!) :
      cop.opId === opId && cop.namespace === namespace && cop.session === view!.session && cop.revision === view!.revision &&
      (cop.source === undefined || sameOperation(cop, view!));
  // An item's lock is this operation's in `state` only if its whole identity is: well-formed,
  // this opId, this namespace.
  const locked = (item: any, state: string) => {
    const lock = continuationOf(item) as any;
    return lock?.state === state && lock.opId === opId && lock.namespace === namespace;
  };
  // Any lock naming this opId at all, well-formed or not: never taken for absence.
  const anyLockOfOp = (item: any) => (continuationOf(item) as any)?.opId === opId;
  // A lock of this opId that cleanup hasn't resolved: anything naming it, except what cleanup
  // leaves on THE DESTINATION (the item with the operation's destination id): its terminal
  // `cancelled{opId}` in this namespace. A source never keeps a lock of a cancelled operation.
  const unresolved = (item: any) => anyLockOfOp(item) && !(item?.id === view!.destination && locked(item, "cancelled"));
  // The items as C3 leaves them (rows 5 and 7): the source read-only and the destination
  // finalizing, both by this operation (opId and namespace), carrying its session.
  const finalizedItems = async (cop: ConsoleOp) => {
    const { x, t } = await itemsOf(cop);
    return locked(x, "read-only") && x?.respondentSession === view!.session &&
      locked(t, "finalizing") && t?.respondentSession === view!.session && t?.continuedFrom?.opId === opId;
  };
  // Every item holding the operation's source or destination id, anywhere: how a lock is
  // known to be absent when the console record can't say where its items are.
  // Bounded by `limits.scan`: a lookup that would read more is never taken as complete, and is
  // reported (two ids normally have at most two holders).
  const holdersOfItems = async () => {
    const snap = await db().collectionGroup("items").where("id", "in", [view!.source, view!.destination]).limit(limits.scan + 1).get();
    if (snap.size > limits.scan) throw new Report(`holder lookup truncated at ${limits.scan}: locks of this operation unverified`);
    return snap.docs.map(d => d.data());
  };
  // A finished console half, by durable evidence that later, valid progress can't undo:
  //   cancelled  the tombstone, this operation's; and no unresolved lock naming this opId (only
  //              the destination's terminal cancelled{opId} may remain) on either item,
  //              verified at the record's items, or, for a tombstone without them, at every
  //              holder of the operation's item ids;
  //   completed  the console record completed, the source read-only by THIS operation (that is
  //              terminal), and the destination continued from it carrying the session and no
  //              lock naming this operation (a later continuation may lock it under its own).
  const finished = async (cop: ConsoleOp | null) => {
    if (!cop || cop.state !== view!.state) return false;
    if (cop.state === "cancelled") {
      if (!sameIdentity(cop, false)) return false;
      if (!cop.source || !cop.destination) return !(await holdersOfItems()).some(unresolved);
      const { x, t } = await itemsOf(cop);
      return !anyLockOfOp(x) && !unresolved(t);
    }
    if (!sameIdentity(cop)) return false;
    const { x, t } = await itemsOf(cop);
    return locked(x, "read-only") && t !== null && t.continuedFrom?.opId === opId &&
      t.respondentSession === view!.session && !anyLockOfOp(t);
  };
  // Before declaring the stores inconsistent: read the api again. If the operation moved (a
  // client finishing meanwhile), the rows start over; only a mismatch that holds is reported.
  const reconsider = async (problem: string) => {
    const seen = JSON.stringify([view!.state, Boolean(view!.ack?.finalized), settlement?.settled ?? null]);
    await read();
    if (JSON.stringify([view!.state, Boolean(view!.ack?.finalized), settlement?.settled ?? null]) === seen) throw new Report(problem);
  };

  await read();
  if (!settlement!) throw new Report("no settlement record");
  // Old enough: created at or before now − threshold (a settled one is checked whatever its age).
  if (!settlement!.settled && settlement!.createdAt > cutoff) {
    report.result = "young";
    return;
  }
  for (let i = 0; i < limits.stepsPerOperation; i++) {
    const cop = await readConsoleOp(namespace, opId);
    if (settlement!.settled) {
      // Settled (perhaps by a client since discovery): a healthy no-op when the console half
      // is finished too.
      if (settlement!.outcome === view!.state && await finished(cop)) { report.result = "settled"; return; }
      await reconsider(`settled in the api (${settlement!.outcome}) with the console unfinished`);
      continue;
    }
    if (view!.state === "cancelled") {
      // A tombstone is immutable: one that isn't this operation's is reported at once.
      if (cop?.state === "cancelled" && !sameIdentity(cop, false)) throw new Report("console tombstone differs from the api's operation");
      if (cop && cop.state !== "cancelled" && cop.state !== "completed" && !sameIdentity(cop)) throw new Report("console operation differs from the api's");
      if (!(await finished(cop))) { // row 1
        if (cop?.state === "completed") { await reconsider("api cancelled, console completed"); continue; }
        // Without a console record, cleanup can't find the items: a lock naming this operation
        // anywhere is unresolved, and reported, never acknowledged as cleaned up.
        if (!cop && (await holdersOfItems()).some(unresolved)) throw new Report("locks of this operation without its console record");
        if (cop?.state === "cancelled" && (!cop.source || !cop.destination)) throw new Report("locks of this operation unresolved by its tombstone");
        await act("cleanup", () => cleanup(view!));
        await read();
        continue;
      }
      await act("settle", () => acks.ackSettled({ ...ref, outcome: "cancelled" })); // row 2
      await read();
      continue;
    }
    if (view!.state === "completed") {
      if (cop?.state !== "completed") { // row 3
        if (cop?.state !== "finalized") { await reconsider(`api completed, console ${cop?.state ?? "missing"}`); continue; }
        if (!sameIdentity(cop)) throw new Report("console operation differs from the api's");
        await act("C5", () => unlock(view!));
        await read();
        continue;
      }
      if (!(await finished(cop))) throw new Report("console completed, items not as C5 leaves them"); // row 4
      await act("settle", () => acks.ackSettled({ ...ref, outcome: "completed" }));
      await read();
      continue;
    }
    if (view!.state === "prepared") {
      // Rows 5 and 7 publish or acknowledge the console's finalization: only for a console
      // record that is this operation, finalized, with its items as C3 leaves them.
      if (cop && cop.state !== "allocated" && cop.state !== "cancelled" && cop.state !== "finalized") {
        await reconsider(`api prepared, console ${cop.state}`);
        continue;
      }
      const verified = cop?.state === "finalized" && sameIdentity(cop) && await finalizedItems(cop);
      if (view!.ack?.finalized) { // row 5
        if (!verified) { await reconsider(`api acknowledged, console ${cop?.state ?? "missing"} or not this operation's`); continue; }
        await act("C4", () => recovery.activate(ref));
        await read();
        continue;
      }
      if (cop?.state === "finalized") { // row 7
        if (!verified) { await reconsider("console finalized, but not this operation's or its items not as C3 leaves them"); continue; }
        await act("C3a", () => acks.ackFinalized({ ...ref, revision: view!.revision, destination: view!.destination, source: view!.source }));
        await read();
        continue;
      }
    }
    if (view!.state === "registered" || view!.state === "prepared") { // row 9
      if (cop && cop.state !== "allocated" && cop.state !== "cancelled") { await reconsider(`api ${view!.state}, console ${cop.state}`); continue; }
      const ifPhase = { state: view!.state, ackFinalized: Boolean(view!.ack?.finalized) };
      await act("cancel", () => recovery.cancelAbandoned({ ...ref, ifPhase }));
      await read();
      continue;
    }
    throw new Report(`phase ${String(view!.state)}`);
  }
  // Out of steps for this pass: not finished, so not forgotten (it stays pending).
  throw new Deferred("steps-exhausted");
}

export type RecoveryHooks = {
  before?: (action: string, opId: string) => void | Promise<void>;
  after?: (action: string, opId: string) => void | Promise<void>;
};

// One bounded pass. Returns what it did for each operation, what it found and couldn't
// resolve, the cursors to resume discovery from, and whether a limit stopped it.
export async function runRecoveryPass({
  recoveryClient,
  consoleClient,
  now = Date.now,
  threshold = THRESHOLD_MS,
  limits: given = {},
  cursors: given_cursors,
  namespaces = [...NAMESPACES],
  hooks = {},
}: {
  recoveryClient: ContinuationClient;
  consoleClient: ContinuationClient;
  now?: () => number;
  threshold?: number;
  limits?: Partial<Limits>;
  // The previous pass's cursors, to resume an incomplete cycle: a source whose cursor is null
  // finished in this cycle and isn't read again; a string resumes after it, and "start" begins.
  // Omitted: a new cycle, every source from the start.
  cursors?: Cursors;
  namespaces?: Namespace[];
  hooks?: RecoveryHooks;
}): Promise<PassResult> {
  const recovery = recoveryRole(recoveryClient);
  const acks = consoleAckRole(consoleClient);
  const limits = { ...DEFAULT_LIMITS, ...given };
  const resuming = given_cursors !== undefined;
  const from: Cursors = given_cursors ?? { unsettled: {}, consoleOps: {}, items: null };
  // Where a source resumes ("start" and a missing entry begin), or false when it finished.
  const resume = (c: string | null | undefined): string | null | false =>
    resuming && c === null ? false : c && c !== "start" ? c : null;
  const cutoff = now() - threshold;
  const result: PassResult = { operations: [], orphans: [], cursors: { unsettled: {}, consoleOps: {}, items: null, pending: [] }, incomplete: false };
  const candidates = new Map<string, { namespace: Namespace; opId: string; found: Set<string> }>();
  const room = () => limits.operations - candidates.size;
  const add = (namespace: Namespace, opId: string, how: string) => {
    const key = `${namespace}\u0000${opId}`;
    if (!candidates.has(key)) candidates.set(key, { namespace, opId, found: new Set() });
    candidates.get(key)!.found.add(how);
  };

  // 0. What the previous pass left pending, first.
  for (const p of from.pending ?? []) {
    if (room() <= 0) { result.cursors.pending!.push(p); continue; }
    if (isNamespace(p.namespace) && namespaces.includes(p.namespace) && typeof p.opId === "string" && p.opId) add(p.namespace, p.opId, "pending");
  }

  // 1. The api's unsettled records, page by page, empty pages included.
  for (const namespace of namespaces) {
    const at = resume(from.unsettled?.[namespace]);
    if (at === false) { result.cursors.unsettled[namespace] = null; continue; }
    let after: string | null = at;
    let pages = 0;
    while (true) {
      if (pages >= limits.pages || room() <= 0) { result.cursors.unsettled[namespace] = after ?? "start"; break; }
      const page = await recovery.unsettled({ namespace, before: cutoff, limit: Math.min(limits.pageSize, room()), after });
      pages++;
      for (const o of page.operations) add(namespace, o.opId, "unsettled");
      after = page.next;
      if (after === null) { result.cursors.unsettled[namespace] = null; break; }
    }
  }

  // 2. The console cross-check: unfinished console operations, then transient item locks.
  for (const namespace of namespaces) {
    const prefix = namespace === "canary" ? "canary-" : "";
    let query = db().collection(`${prefix}continuation-ops`).where("state", "in", UNFINISHED_CONSOLE_STATES)
      .orderBy(admin.firestore.FieldPath.documentId()) as FirebaseFirestore.Query;
    const start = resume(from.consoleOps?.[namespace]);
    if (start === false) { result.cursors.consoleOps[namespace] = null; continue; }
    if (start) query = query.startAfter(start);
    const size = Math.min(limits.scan, Math.max(room(), 0));
    if (size <= 0) { result.cursors.consoleOps[namespace] = start ?? "start"; continue; }
    const snap = await query.limit(size).get();
    for (const doc of snap.docs) {
      const op = doc.data();
      if (typeof op.opId !== "string" || doc.id !== sha256(op.opId)) {
        result.orphans.push({ kind: "console-op", namespace, opId: typeof op.opId === "string" ? op.opId : null, path: doc.ref.path, problem: "malformed console operation" });
        continue;
      }
      add(namespace, op.opId, "console-op");
    }
    result.cursors.consoleOps[namespace] = snap.size === size ? snap.docs[snap.size - 1].id : null;
  }
  {
    let query = db().collectionGroup("items").where(`${CONTINUATION_FIELD}.state`, "in", TRANSIENT_ITEM_STATES)
      .orderBy(admin.firestore.FieldPath.documentId()) as FirebaseFirestore.Query;
    const at = resume(from.items);
    if (at) query = query.startAfter(db().doc(at));
    const size = Math.min(limits.scan, Math.max(room(), 0));
    if (at === false) {
      result.cursors.items = null;
    } else if (size <= 0) {
      result.cursors.items = at ?? "start";
    } else {
      const snap = await query.limit(size).get();
      for (const doc of snap.docs) {
        const lock = continuationOf(doc.data()) as any;
        if (typeof lock?.opId !== "string" || !lock.opId || !isNamespace(lock.namespace)) {
          result.orphans.push({ kind: "item", namespace: null, opId: typeof lock?.opId === "string" ? lock.opId : null, path: doc.ref.path, problem: "malformed lock" });
          continue;
        }
        if (namespaces.includes(lock.namespace)) add(lock.namespace, lock.opId, `item:${doc.ref.path}`);
      }
      result.cursors.items = snap.size === size ? snap.docs[snap.size - 1].ref.path : null;
    }
  }
  result.incomplete = Object.values(result.cursors.unsettled).some(c => c !== null) ||
    Object.values(result.cursors.consoleOps).some(c => c !== null) || result.cursors.items !== null;

  // 3. Each candidate, resolved through the api's status, then the rows.
  for (const c of candidates.values()) {
    const report: OperationReport = { namespace: c.namespace, opId: c.opId, found: [...c.found].sort(), actions: [], result: "deferred" };
    result.operations.push(report);
    try {
      await recoverOne({ namespace: c.namespace, opId: c.opId, recovery, acks, limits, cutoff, hooks, report });
    } catch (err) {
      if (err instanceof Report) {
        report.result = "reported";
        report.problem = err.problem;
      } else if (err instanceof ContinuationCallError && err.reason === "unknown-operation") {
        report.result = "reported";
        report.problem = "missing-operation";
        for (const how of c.found) {
          if (how === "console-op") result.orphans.push({ kind: "console-op", namespace: c.namespace, opId: c.opId, path: consoleOpRef(c.namespace, c.opId).path, problem: "missing-operation" });
          if (how.startsWith("item:")) result.orphans.push({ kind: "item", namespace: c.namespace, opId: c.opId, path: how.slice(5), problem: "missing-operation" });
        }
      } else if (err instanceof Deferred || (err instanceof ContinuationCallError && err.temporary)) {
        // Unavailable, or out of steps: pending, for the next pass.
        report.problem = err instanceof Deferred ? err.problem : err.reason;
        result.cursors.pending!.push({ namespace: c.namespace, opId: c.opId });
      } else {
        throw err;
      }
    }
  }
  if (result.cursors.pending!.length > 0) result.incomplete = true;
  return result;
}
