// The console's continuation steps, protocol (c) (graffiticode repo:
// docs/c4-continuation-race-review.md §5; the api half is packages/api/src/continuations.js at
// 2d80020b). Each step is ONE console Firestore transaction and never reads the api inside it:
// the api's answer for the operation (its `view`, as the continuation routes return it) is the
// evidence, and each step checks it against the console's own record.
//
//   allocate (C1)  C0's answer, `registered`; no console record for opId, a cancelled one (the
//                  tombstone) refusing; the source X: the one item anywhere with that id, held
//                  by the source principal, respondent-bound, carrying S as its established
//                  session, unlocked, without a running generation, at the registered version
//                  (`updated`), still holding the task its evidence was read from, whose program
//                  carries S exactly once; the destination T: no item with that id anywhere.
//                  Writes X continuing{opId}, T pending{opId} (a copy of X's program and
//                  answers, keeping S) and the console operation `allocated`.
//   finalize (C3)  the api's `prepared` (or `completed`); the console operation `allocated`, X
//                  continuing{opId}, T pending{opId}: X read-only{opId}, T finalizing{opId}, the
//                  operation `finalized`. A no-op once finalized.
//   unlock (C5)    the api's `completed`, with the operation's own result: T active (its lock
//                  removed), the operation `completed`. X stays read-only. A no-op once completed.
//   cleanup        the api's `cancelled`: the tombstone (the operation `cancelled`, created even
//                  when C1 never ran) and, for THIS opId's locks only, X back to open and T
//                  cancelled{opId}. So a C1 delayed past the tombstone is refused, and a C1 or C3
//                  that committed before it is reverted. Once done, a replay writes nothing.
//
// The paths: items are `users/<uid>/items/<id>`, the uid being the principal's; the console
// operation is `<ns>continuation-ops/<sha256(opId)>` (continuation-locks.ts). Only user
// destinations are supported: a free-plan destination's expiry and workspace listing aren't
// decided, so the driver refuses one before C0.

import admin from "firebase-admin";
import { db } from "./db.js";
import { ConflictError } from "./errors.js";
import { isActiveGeneration } from "./generation-protocol.js";
import { RESPONDENT_SESSION_FIELD, isRespondentBound, surveySessions, type TaskHead } from "./respondent-session.js";
import { CONTENT_REVISION_FIELD, CONTINUATION_FIELD, continuationOf, consoleOpRef, isNamespace, type Namespace } from "./continuation-locks.js";

export const INSTALLATION = "graffiticode";

export type Principal =
  | { kind: "user"; uid: string; installation: string }
  | { kind: "freePlan"; uid: string; workspace: string; installation: string };

// The api's answer for an operation (routes/continuations.js `view`).
export type OperationView = {
  opId: string;
  namespace: string;
  state: "registered" | "prepared" | "completed" | "cancelled";
  session: string;
  source: string;
  destination: string;
  expectedRevision: number;
  revision: number;
  ack: { finalized?: { revision: number; destination: string; source: string; at?: number } };
  result: { revision: number; destination: string } | null;
  cancelReason: string | null;
};

export type ConsoleOp = {
  opId: string;
  namespace: Namespace;
  state: "allocated" | "finalized" | "completed" | "cancelled";
  session?: string;
  revision?: number;
  source?: { itemId: string; uid: string };
  destination?: { itemId: string; uid: string };
  cancelReason?: string | null;
  createdAt?: number;
  updatedAt?: number;
};

// A console step's refusal: permanent for this operation as it now stands.
export class ContinuationRefused extends ConflictError {
  constructor(reason: string, detail?: string) {
    super(reason, detail ? `${reason}: ${detail}` : reason);
    this.name = "ContinuationRefused";
  }
}
const refuse = (reason: string, detail?: string): never => {
  throw new ContinuationRefused(reason, detail);
};

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const itemRef = (uid: string, id: string) => db().doc(`users/${uid}/items/${id}`);
const holders = (id: string) => db().collectionGroup("items").where("id", "==", id).limit(2);

// Whether the item at users/<uid>/items/<id> is held by principal p: the same rule as the
// respondent-authority route (console/src/lib/respondent-authority.ts), so the shared trial uid
// is only ever a free-plan principal with the item's own workspace.
export const heldBy = (uid: string, item: any, p: Principal, freePlanUid: string) => {
  if (!nonEmpty(freePlanUid) || !p || p.installation !== INSTALLATION || p.uid !== uid) return false;
  if (p.kind === "freePlan") return uid === freePlanUid && item?.freePlan === true && nonEmpty(p.workspace) && item.sessionNamespace === p.workspace;
  if (p.kind === "user") return uid !== freePlanUid && item?.freePlan !== true;
  return false;
};

// The item's version, as C0 registers it and C1 checks it: its content revision, which every
// write of its program increments (continuation-locks.ts), 0 for one never revised since.
export const sourceVersionOf = (item: any): number | null => {
  const v = item?.[CONTENT_REVISION_FIELD] ?? 0;
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
};

const checkView = (view: OperationView, states: string[]) => {
  if (!view || !nonEmpty(view.opId) || !isNamespace(view.namespace)) refuse("operation-invalid");
  if (!states.includes(view.state)) refuse("unexpected-phase", view.state);
  return view.namespace as Namespace;
};

// The console record and the api's answer must describe the same operation.
export const sameOperation = (op: ConsoleOp, view: OperationView) =>
  op.opId === view.opId && op.namespace === view.namespace && op.session === view.session &&
  op.source?.itemId === view.source && op.destination?.itemId === view.destination && op.revision === view.revision;

// The destination: X's program and answers, keeping S, as a new item of the destination's.
const destinationDoc = ({ x, view, evidence, proof, now }: { x: any; view: OperationView; evidence: TaskHead; proof: { kind: string; claimId?: string }; now: number }) => {
  const doc: Record<string, unknown> = {
    id: view.destination,
    name: x.name ?? "unnamed",
    lang: x.lang,
    mark: 1,
    help: typeof x.help === "string" ? x.help : "[]",
    isPublic: false,
    client: "console",
    upstreamLangs: Array.isArray(x.upstreamLangs) ? x.upstreamLangs : [],
    // The canonical program; posted under the destination's owner when it is first read after
    // C5 (items.ts getItem), as a claimed copy is.
    code: evidence.code,
    taskId: null,
    [RESPONDENT_SESSION_FIELD]: view.session,
    continuedFrom: { item: view.source, opId: view.opId, revision: view.revision, namespace: view.namespace },
    [CONTINUATION_FIELD]: { state: "pending", opId: view.opId, namespace: view.namespace },
    created: now,
    updated: now,
  };
  if (proof.kind === "claim" && nonEmpty(proof.claimId)) doc.claimId = proof.claimId;
  return doc;
};

// C1.
export async function allocate({ view, sourcePrincipal, destPrincipal, sourceVersion, evidence, proof, freePlanUid, now = Date.now() }: {
  view: OperationView;
  sourcePrincipal: Principal;
  destPrincipal: Principal;
  sourceVersion: number;
  evidence: TaskHead;
  proof: { kind: string; claimId?: string };
  freePlanUid: string;
  now?: number;
}): Promise<ConsoleOp> {
  const namespace = checkView(view, ["registered"]);
  if (destPrincipal?.kind !== "user") refuse("destination-unsupported");
  const S = view.session;
  const opRef = consoleOpRef(namespace, view.opId);
  const xRef = itemRef(sourcePrincipal.uid, view.source);
  const tRef = itemRef(destPrincipal.uid, view.destination);
  return db().runTransaction(async (tx) => {
    const opSnap = await tx.get(opRef);
    const existing = opSnap.data() as ConsoleOp | undefined;
    if (existing?.state === "cancelled") refuse("continuation-cancelled");
    if (existing) {
      if (!sameOperation(existing, view)) refuse("operation-mismatch");
      return existing;
    }
    // A transfer's recipient is a named user, who must still exist when C1 allocates their
    // destination; authority publishes to them later, at C4 (a claim's destination is the
    // authenticated respondent).
    const recipient = proof.kind === "transfer" ? tx.get(db().doc(`users/${destPrincipal.uid}`)) : null;
    const [xSnap, xHolders, tSnap, tHolders, rSnap] = await Promise.all([tx.get(xRef), tx.get(holders(view.source)), tx.get(tRef), tx.get(holders(view.destination)), recipient]);
    if (rSnap && !rSnap.exists) refuse("recipient-unknown");
    const x = xSnap.data();
    if (!x) refuse("unknown-item", view.source);
    if (xHolders.size !== 1 || xHolders.docs[0].ref.path !== xRef.path) refuse("item-ambiguous", view.source);
    if (!heldBy(sourcePrincipal.uid, x, sourcePrincipal, freePlanUid)) refuse("not-respondent");
    if (!isRespondentBound(x.lang)) refuse("not-respondent-bound");
    // The session: established on the item, and the item is its source (unbound: the item IS S;
    // bound: the destination of the revision the api expects, as its continuedFrom records).
    if (x[RESPONDENT_SESSION_FIELD] !== S) refuse("not-session-source");
    if (view.expectedRevision === 0 ? view.source !== S : x.continuedFrom?.revision !== view.expectedRevision) refuse("not-session-source");
    if (continuationOf(x)) refuse("item-locked", continuationOf(x)?.state);
    if (isActiveGeneration(x)) refuse("generation-in-progress");
    if (sourceVersionOf(x) !== sourceVersion) refuse("source-changed");
    // The program: the canonical task the evidence read, still the item's, carrying S once.
    if (!evidence || !nonEmpty(x.taskId) || evidence.taskId !== x.taskId) refuse("source-changed", "task");
    if (!isRespondentBound(evidence.lang)) refuse("not-respondent-bound", "task");
    const sessions = surveySessions(evidence.code);
    if (!sessions || sessions.length !== 1 || sessions[0] !== S) refuse("not-session-source", "program");
    if (tSnap.exists || !tHolders.empty) refuse("destination-exists");
    const op: ConsoleOp = {
      opId: view.opId,
      namespace,
      state: "allocated",
      session: S,
      revision: view.revision,
      source: { itemId: view.source, uid: sourcePrincipal.uid },
      destination: { itemId: view.destination, uid: destPrincipal.uid },
      createdAt: now,
      updatedAt: now,
    };
    tx.update(xRef, { [CONTINUATION_FIELD]: { state: "continuing", opId: view.opId, namespace } });
    tx.create(tRef, destinationDoc({ x, view, evidence, proof, now }));
    tx.create(opRef, op);
    return op;
  });
}

const lockIs = (item: any, state: string, opId: string) => {
  const lock = continuationOf(item);
  return lock?.state === state && lock.opId === opId;
};

// C3.
export async function finalize(view: OperationView, now = Date.now()): Promise<ConsoleOp> {
  const namespace = checkView(view, ["prepared", "completed"]);
  const opRef = consoleOpRef(namespace, view.opId);
  return db().runTransaction(async (tx) => {
    const op = (await tx.get(opRef)).data() as ConsoleOp | undefined;
    if (!op) refuse("not-allocated");
    if (op.state === "cancelled") refuse("continuation-cancelled");
    if (!sameOperation(op, view)) refuse("operation-mismatch");
    if (op.state === "finalized" || op.state === "completed") return op;
    const xRef = itemRef(op.source!.uid, op.source!.itemId);
    const tRef = itemRef(op.destination!.uid, op.destination!.itemId);
    const [x, t] = (await Promise.all([tx.get(xRef), tx.get(tRef)])).map(s => s.data());
    if (!lockIs(x, "continuing", op.opId)) refuse("source-not-locked");
    if (!lockIs(t, "pending", op.opId)) refuse("destination-not-pending");
    tx.update(xRef, { [CONTINUATION_FIELD]: { state: "read-only", opId: op.opId, namespace } });
    tx.update(tRef, { [CONTINUATION_FIELD]: { state: "finalizing", opId: op.opId, namespace } });
    tx.update(opRef, { state: "finalized", updatedAt: now });
    return { ...op, state: "finalized", updatedAt: now };
  });
}

// C5.
export async function unlock(view: OperationView, now = Date.now()): Promise<ConsoleOp> {
  const namespace = checkView(view, ["completed"]);
  if (view.result?.destination !== view.destination || view.result?.revision !== view.revision) refuse("operation-mismatch", "result");
  const opRef = consoleOpRef(namespace, view.opId);
  return db().runTransaction(async (tx) => {
    const op = (await tx.get(opRef)).data() as ConsoleOp | undefined;
    if (!op) refuse("not-allocated");
    if (!sameOperation(op, view)) refuse("operation-mismatch");
    if (op.state === "completed") return op;
    if (op.state !== "finalized") refuse("unexpected-phase", op.state);
    const tRef = itemRef(op.destination!.uid, op.destination!.itemId);
    const t = (await tx.get(tRef)).data();
    if (!lockIs(t, "finalizing", op.opId)) refuse("destination-not-finalizing");
    tx.update(tRef, { [CONTINUATION_FIELD]: admin.firestore.FieldValue.delete() });
    tx.update(opRef, { state: "completed", updatedAt: now });
    return { ...op, state: "completed", updatedAt: now };
  });
}

// The console half of C-cancel, after the api's cancellation.
export async function cleanup(view: OperationView, now = Date.now()): Promise<ConsoleOp> {
  const namespace = checkView(view, ["cancelled"]);
  const opRef = consoleOpRef(namespace, view.opId);
  return db().runTransaction(async (tx) => {
    const op = (await tx.get(opRef)).data() as ConsoleOp | undefined;
    if (op && op.state !== "cancelled" && !sameOperation(op, view)) refuse("operation-mismatch");
    if (op?.state === "completed") refuse("unexpected-phase", "completed");
    const xRef = op?.source ? itemRef(op.source.uid, op.source.itemId) : null;
    const tRef = op?.destination ? itemRef(op.destination.uid, op.destination.itemId) : null;
    const [x, t] = await Promise.all([xRef ? tx.get(xRef).then(s => s.data()) : null, tRef ? tx.get(tRef).then(s => s.data()) : null]);
    const xLocked = Boolean(xRef) && (lockIs(x, "continuing", view.opId) || lockIs(x, "read-only", view.opId));
    const tLocked = Boolean(tRef) && (lockIs(t, "pending", view.opId) || lockIs(t, "finalizing", view.opId));
    // Already cleaned up: the terminal record is never written again.
    if (op?.state === "cancelled" && !xLocked && !tLocked) return op;
    const tombstone: ConsoleOp = op
      ? { ...op, state: "cancelled", cancelReason: op.cancelReason ?? view.cancelReason ?? null, updatedAt: now }
      : { opId: view.opId, namespace, state: "cancelled", session: view.session, revision: view.revision, cancelReason: view.cancelReason ?? null, createdAt: now, updatedAt: now };
    if (op?.state !== "cancelled") tx.set(opRef, tombstone);
    if (xLocked) tx.update(xRef!, { [CONTINUATION_FIELD]: admin.firestore.FieldValue.delete() });
    if (tLocked) tx.update(tRef!, { [CONTINUATION_FIELD]: { state: "cancelled", opId: view.opId, namespace } });
    return tombstone;
  });
}

export const readConsoleOp = async (namespace: Namespace, opId: string): Promise<ConsoleOp | null> =>
  ((await consoleOpRef(namespace, opId).get()).data() as ConsoleOp | undefined) ?? null;
