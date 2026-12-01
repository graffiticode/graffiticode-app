// What a parent action (a claim, continuation-claims.ts; a transfer, continuation-transfers.ts)
// does for each of its continuations: run it under its recorded input and record its outcome.
//
// - A terminal outcome (completed, refused, cancelled) is written once and never replaced, so it
//   survives retries and later transfers of the destination.
// - An operation under the opId is finished or adopted only once this request was ADMITTED to it
//   (C0 accepted this request's digest, in this attempt). One the api holds for another request
//   (`operation-mismatch`) is never cancelled, advanced or recorded as this action's; the
//   recovery runner handles it on its own terms.
// - Before a refusal is recorded for an operation this request was admitted to, its
//   cancellation, cleanup and settlement are finished (past C4 it is recorded as completed).
// - A refusal of the attempt's credentials (CREDENTIAL_REFUSALS) stops the attempt and leaves
//   the outcome pending; it never refuses a source or cancels an operation. Temporary failures
//   leave it pending too, for a retry.

import { db } from "./db.js";
import type { TaskHead } from "./respondent-session.js";
import { ContinuationCallError, type ContinuationClient } from "./continuation-client.js";
import { CREDENTIAL_REFUSALS, cancelContinuation, runContinuation, type Action, type DriverHooks, type FrozenSource, type VerifiedRespondent } from "./continuation-driver.js";

export const TERMINAL = ["completed", "refused", "cancelled"];

export type ChildOutcome = {
  opId: string;
  itemId: string;
  outcome: "pending" | "completed" | "refused" | "cancelled";
  reason?: string | null;
  destination?: string;
  revision?: number;
  namespace?: string | null;
  lastError?: string | null;
  at?: number;
};

export const isTerminal = (c: ChildOutcome | undefined): c is ChildOutcome => Boolean(c && TERMINAL.includes(c.outcome));

// A terminal outcome, written once: a later write never replaces it.
export async function recordTerminal(ref: FirebaseFirestore.DocumentReference, child: ChildOutcome): Promise<ChildOutcome> {
  return db().runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data() as ChildOutcome | undefined;
    if (isTerminal(current)) return current;
    tx.set(ref, child);
    return child;
  });
}
export async function recordPending(ref: FirebaseFirestore.DocumentReference, child: ChildOutcome) {
  await db().runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data() as ChildOutcome | undefined;
    if (isTerminal(current)) return;
    tx.set(ref, child);
  });
}

// After a refusal: what the api holds for the opId, finished only if this request was admitted.
async function settleRefused(client: ContinuationClient, opId: string, admitted: boolean, reason: string, hooks: DriverHooks):
  Promise<{ completed?: { destination: string; revision: number; namespace: string } }> {
  if (!admitted) return {};
  let st;
  try {
    st = await client.status({ opId });
  } catch (err) {
    if (err instanceof ContinuationCallError && err.reason === "unknown-operation" && err.status !== null) return {};
    throw err;
  }
  if (st.settlement?.settled) {
    // Already finished: a completed outcome is kept as completed.
    return st.operation.state === "completed" ? { completed: { destination: st.operation.destination, revision: st.operation.revision, namespace: st.operation.namespace } } : {};
  }
  const out = await cancelContinuation({ client, opId, reason, hooks });
  return out.outcome === "completed" ? { completed: { destination: out.destination, revision: out.revision, namespace: out.namespace } } : {};
}

// Run one continuation under its recorded input and record what came of it. `attemptError` is set
// when the attempt's credentials were refused: the caller stops the attempt there.
export async function runChild({ client, ref, opId, source, action, respondent, freePlanUid, readTask, frozen, hooks, now, cancelReason }: {
  client: ContinuationClient;
  ref: FirebaseFirestore.DocumentReference;
  opId: string;
  source: { uid: string; itemId: string };
  action: Action;
  respondent: VerifiedRespondent;
  freePlanUid: string;
  readTask: (taskId: string) => Promise<TaskHead>;
  frozen: FrozenSource;
  hooks: DriverHooks;
  now: () => number;
  // The reason this action gives the api when it cancels an operation it was admitted to.
  cancelReason: string;
}): Promise<{ item: ChildOutcome; attemptError?: string }> {
  const base = { opId, itemId: source.itemId };
  let admitted = false;
  const tracking: DriverHooks = { ...hooks, after: async (step, id) => { if (step === "C0") admitted = true; await hooks.after?.(step, id); } };
  const pending = async (reason: string): Promise<ChildOutcome> => {
    const item: ChildOutcome = { ...base, outcome: "pending", lastError: reason, at: now() };
    await recordPending(ref, item);
    return item;
  };
  try {
    const out = await runContinuation({
      client, opId, source, action, respondent, freePlanUid, readTask, hooks: tracking, now,
      frozen: { session: frozen.session, expectedRevision: frozen.expectedRevision, sourceVersion: frozen.sourceVersion, taskId: frozen.taskId },
    });
    if (out.outcome === "completed") {
      return { item: await recordTerminal(ref, { ...base, outcome: "completed", destination: out.destination, revision: out.revision, namespace: out.namespace, at: now() }) };
    }
    if (out.outcome === "refused" && CREDENTIAL_REFUSALS.has(out.reason)) {
      return { item: await pending(out.reason), attemptError: out.reason };
    }
    // Refused or cancelled: what this request was admitted to is finished first.
    const { completed } = await settleRefused(client, opId, admitted, cancelReason, tracking);
    if (completed) return { item: await recordTerminal(ref, { ...base, outcome: "completed", ...completed, at: now() }) };
    const reason = out.outcome === "refused" ? out.reason : out.reason ?? "cancelled";
    return { item: await recordTerminal(ref, { ...base, outcome: out.outcome === "cancelled" ? "cancelled" : "refused", reason, namespace: out.namespace, at: now() }) };
  } catch (err: any) {
    // Temporary, or the caller's credentials refused at a later step: pending, the operation left
    // as it is for a retry.
    if (err instanceof ContinuationCallError && (err.temporary || CREDENTIAL_REFUSALS.has(err.reason))) {
      return { item: await pending(err.reason), ...(CREDENTIAL_REFUSALS.has(err.reason) ? { attemptError: err.reason } : {}) };
    }
    throw err;
  }
}
