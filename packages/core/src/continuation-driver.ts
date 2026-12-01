// One continuation, driven end to end: C0 → C1 → C2 → C3 → C3a → C4 → C5 → the settled
// acknowledgement (graffiticode repo: docs/c4-continuation-race-review.md §5,
// docs/c4-runtime-lifecycle.md §7). Not wired into any route or flow: claim orchestration,
// transfers and the recovery runner come separately and will call this.
//
// Resumable by replay. Running it again with the same input resumes from whatever committed:
// C0 replays (the request digest pins the source's registered version, so a source that changed
// since is `operation-mismatch`, and nothing is done), and every later step is a no-op once
// done. The api's phase is read first and decides the next step, as the recovery rows do:
//   cancelled  the console cleanup (tombstone, this opId's locks reverted), then settle
//   completed  C5 unlock, then settle (the only way forward after C4)
//   registered C1 (a console refusal cancels the operation: nothing was locked), then C2
//   prepared   C3 (if not yet), C3a (if not yet), then C4
// A temporary failure (the api or the console unavailable, `respondent-continuing`, a barrier
// that is closed) is thrown as is: the caller retries later with the same opId, and nothing is
// left that a retry or the runner can't finish. A permanent refusal before C4 cancels the
// operation; after C4 there is only rolling forward.
//
// The principals are built here from the verified respondent, by the api's own rule
// (principalsFor), and C1 checks the source item's holder against the source principal. Only
// user destinations are supported (continuation-console.ts).

import { db } from "./db.js";
import { respondentSessionsEnabled, RESPONDENT_SESSION_FIELD, type TaskHead } from "./respondent-session.js";
import {
  ContinuationRefused, INSTALLATION, allocate, cleanup, finalize, readConsoleOp, sourceVersionOf, unlock,
  type OperationView, type Principal,
} from "./continuation-console.js";
import { ContinuationCallError, type ContinuationClient, type Proof, type Respondent } from "./continuation-client.js";
import { attestedWorkspace } from "./lib/workspace-attestation.js";
import { isNamespace } from "./continuation-locks.js";

export type ContinuationOutcome =
  | { outcome: "completed"; opId: string; namespace: string; destination: string; revision: number }
  | { outcome: "cancelled"; opId: string; namespace: string; reason: string | null }
  | { outcome: "refused"; opId: string; namespace: string | null; reason: string };

export type DriverHooks = { after?: (step: string, opId: string) => void | Promise<void> };

const MAX_STEPS = 16;

// Refusals of the CALLER, not of the operation: this service's identity or role, or the
// respondent's credentials. They say nothing about whether the continuation can proceed, so
// at any step they stop the run with the operation left as it is, resumable with valid
// credentials; they never cancel it.
export const CREDENTIAL_REFUSALS = new Set([
  "respondent-credential-missing", "respondent-credential-invalid", "respondent-unattested", "workspace-unattested",
  "claim-workspace-unattested", "claim-needs-user", "continuation-caller-invalid", "continuation-caller-not-allowed",
  "continuation-role-not-allowed",
]);
const PERMANENT_CANCEL_REASONS = { C1: "allocation-refused", C2: "prepare-refused", C3: "finalize-refused" } as const;

const refusedOutcome = (opId: string, namespace: string | null, reason: string): ContinuationOutcome => ({ outcome: "refused", opId, namespace, reason });

// Everything the driver does after C0, for an operation the api already holds.
async function advance({ client, view: first, allocation, hooks, now }: {
  client: ContinuationClient;
  view: OperationView;
  allocation: Omit<Parameters<typeof allocate>[0], "view"> | null;
  hooks: DriverHooks;
  now: () => number;
}): Promise<ContinuationOutcome> {
  let view = first;
  let refused: string | null = null;
  const after = async (step: string) => { await hooks.after?.(step, view.opId); };
  const opRef = () => ({ opId: view.opId, namespace: view.namespace });
  const refresh = async () => { view = (await client.status({ opId: view.opId })).operation; };
  // Cancel at the api (the console may, until C4), then the loop cleans up. Past C4: roll forward.
  const cancelOp = async (reason: string) => {
    try {
      view = await client.cancel({ ...opRef(), reason });
      await after("cancel");
    } catch (err) {
      if (err instanceof ContinuationCallError && err.status !== null && err.reason === "past-point-of-no-return") return refresh();
      throw err;
    }
  };
  // A refusal of an api step: a terminal operation is re-read; anything temporary is thrown;
  // anything else permanent cancels.
  const apiRefused = async (err: unknown, cancelReason: string | null) => {
    // Only the api's own permanent refusal (it answered, with a reason) decides anything here:
    // a local failure, such as an answer that couldn't be validated, may hide a committed step.
    if (!(err instanceof ContinuationCallError) || err.temporary || err.status === null) throw err;
    if (CREDENTIAL_REFUSALS.has(err.reason)) throw err;
    if (err.reason === "operation-terminal") return refresh();
    if (cancelReason === null) throw err;
    refused ??= err.reason;
    return cancelOp(cancelReason);
  };

  for (let i = 0; i < MAX_STEPS; i++) {
    if (!isNamespace(view.namespace)) throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: "namespace" });
    if (view.state === "cancelled") {
      await cleanup(view, now());
      await after("cleanup");
      await client.ackSettled({ ...opRef(), outcome: "cancelled" });
      await after("settled");
      return refused ? refusedOutcome(view.opId, view.namespace, refused) : { outcome: "cancelled", opId: view.opId, namespace: view.namespace, reason: view.cancelReason };
    }
    if (view.state === "completed") {
      await unlock(view, now());
      await after("C5");
      await client.ackSettled({ ...opRef(), outcome: "completed" });
      await after("settled");
      return { outcome: "completed", opId: view.opId, namespace: view.namespace, destination: view.destination, revision: view.revision };
    }
    const cop = await readConsoleOp(view.namespace, view.opId);
    if (view.state === "registered") {
      if (cop?.state === "cancelled") { await cancelOp("requested"); continue; }
      if (!cop) {
        if (!allocation) throw new ContinuationRefused("not-allocated", "C1 needs the registration's request");
        try {
          await allocate({ view, ...allocation, now: now() });
          await after("C1");
        } catch (err) {
          if (!(err instanceof ContinuationRefused)) throw err;
          refused ??= err.reason;
          await cancelOp(PERMANENT_CANCEL_REASONS.C1);
          continue;
        }
      }
      try {
        view = await client.prepare(opRef());
        await after("C2");
      } catch (err) {
        await apiRefused(err, PERMANENT_CANCEL_REASONS.C2);
      }
      continue;
    }
    if (view.state === "prepared") {
      if (!cop) throw new ContinuationRefused("not-allocated", "prepared without the console's allocation");
      if (cop.state === "allocated") {
        try {
          await finalize(view, now());
          await after("C3");
        } catch (err) {
          if (!(err instanceof ContinuationRefused)) throw err;
          if (err.reason === "continuation-cancelled") { await refresh(); continue; }
          refused ??= err.reason;
          await cancelOp(PERMANENT_CANCEL_REASONS.C3);
          continue;
        }
      }
      if (!view.ack?.finalized) {
        try {
          view = await client.ackFinalized({ ...opRef(), revision: view.revision, destination: view.destination, source: view.source });
          await after("C3a");
        } catch (err) {
          await apiRefused(err, null);
          continue;
        }
      }
      try {
        view = await client.activate(opRef());
        await after("C4");
      } catch (err) {
        await apiRefused(err, null);
      }
      continue;
    }
    throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: `phase ${String(view.state)}` });
  }
  throw new ContinuationCallError("continuation-stalled", { temporary: true, message: view.opId });
}

// The action, as the console's caller states it: a claim of a free-plan workspace's item by
// the signed-in respondent, or a transfer by the respondent holding the source to a named user.
export type Action = { kind: "claim"; claimId: string } | { kind: "transfer"; recipient: Principal };

// The respondent, from ONE verified console authentication: its uid and the access token it
// presented (relayed to the api, which validates it for the same uid), and for a free-plan
// respondent the signed workspace credential with the workspace it must cover.
export type VerifiedRespondent = Respondent & { uid: string };

// Both principals, by the rule the api's ingress uses (respondent.js principalOf, and
// routes/continuations.js principalsFor), from the verified respondent and the attested
// workspace. Never taken from the caller, so C1 checks the source item against the principal
// the api itself builds.
export async function principalsFor(action: Action, respondent: VerifiedRespondent, freePlanUid: string):
  Promise<{ sourcePrincipal: Principal; destPrincipal: Principal; proof: Proof } | { refused: string }> {
  const uid = respondent?.uid;
  if (typeof uid !== "string" || !uid) return { refused: "respondent-credential-missing" };
  const workspace = respondent.workspace === undefined || respondent.workspace === null
    ? null
    : await attestedWorkspace(respondent.workspaceCredential, respondent.workspace);
  if (respondent.workspace !== undefined && respondent.workspace !== null && !workspace) return { refused: "workspace-unattested" };
  if (action?.kind === "claim") {
    if (typeof action.claimId !== "string" || !action.claimId || action.claimId.length > 512) return { refused: "continuation-request-invalid" };
    if (uid === freePlanUid) return { refused: "claim-needs-user" };
    if (!workspace) return { refused: "claim-workspace-unattested" };
    return {
      sourcePrincipal: { kind: "freePlan", uid: freePlanUid, workspace, installation: INSTALLATION },
      destPrincipal: { kind: "user", uid, installation: INSTALLATION },
      proof: { kind: "claim", claimId: action.claimId },
    };
  }
  if (action?.kind === "transfer") {
    const sourcePrincipal: Principal = uid === freePlanUid
      ? { kind: "freePlan", uid, workspace: workspace ?? "", installation: INSTALLATION }
      : { kind: "user", uid, installation: INSTALLATION };
    if (sourcePrincipal.kind === "freePlan" && !workspace) return { refused: "respondent-unattested" };
    const r = action.recipient;
    // Only user destinations (continuation-console.ts), never the shared trial uid.
    if (r?.kind !== "user") return { refused: "destination-unsupported" };
    if (typeof r.uid !== "string" || !r.uid || r.uid === freePlanUid || r.installation !== INSTALLATION || Object.keys(r).length !== 3) return { refused: "principal-invalid" };
    if (r.uid === uid && sourcePrincipal.kind === "user") return { refused: "continuation-request-invalid" };
    return { sourcePrincipal, destPrincipal: { kind: "user", uid: r.uid, installation: INSTALLATION }, proof: { kind: "transfer" } };
  }
  return { refused: "continuation-request-invalid" };
}

// What a continuation's request is built from: the source's session, the revision the api
// expects, its content revision (the registered version) and the task C1's evidence is read
// from. A session that isn't established is null (the continuation is refused before C0).
export type FrozenSource = { session: string | null; expectedRevision: number | null; sourceVersion: number; taskId: string | null };

export const frozenSourceOf = (itemId: string, x: any): FrozenSource => {
  const session = typeof x?.[RESPONDENT_SESSION_FIELD] === "string" && x[RESPONDENT_SESSION_FIELD] ? x[RESPONDENT_SESSION_FIELD] : null;
  const expectedRevision = session === null ? null : itemId === session && !x.continuedFrom ? 0 : (Number.isSafeInteger(x.continuedFrom?.revision) ? x.continuedFrom.revision : null);
  return { session, expectedRevision, sourceVersion: sourceVersionOf(x) ?? -1, taskId: typeof x?.taskId === "string" && x.taskId ? x.taskId : null };
};

// Continue the response held in the source item under another owner.
export async function runContinuation({
  client,
  opId,
  source,
  action,
  respondent,
  freePlanUid,
  readTask,
  hooks = {},
  now = Date.now,
  frozen,
}: {
  // The source's input as recorded earlier (continuation-claims.ts): used instead of reading the
  // source now, so every retry makes the same request.
  frozen?: FrozenSource;
  client: ContinuationClient;
  opId: string;
  // Where the source item lives (users/<uid>/items/<itemId>).
  source: { uid: string; itemId: string };
  action: Action;
  respondent: VerifiedRespondent;
  freePlanUid: string;
  // The source's canonical task, as the api holds it (respondent-session.ts taskHead, with an
  // auth that can read it).
  readTask: (taskId: string) => Promise<TaskHead>;
  hooks?: DriverHooks;
  now?: () => number;
}): Promise<ContinuationOutcome> {
  // Local checks, before anything is registered.
  if (!respondentSessionsEnabled()) return refusedOutcome(opId, null, "respondent-sessions-off");
  if (typeof freePlanUid !== "string" || !freePlanUid) return refusedOutcome(opId, null, "free-plan-uid-missing");
  if (typeof opId !== "string" || !opId || opId.length > 512) return refusedOutcome(opId, null, "continuation-request-invalid");
  const principals = await principalsFor(action, respondent, freePlanUid);
  if ("refused" in principals) return refusedOutcome(opId, null, principals.refused);
  const { sourcePrincipal, destPrincipal, proof } = principals;
  // The source item is the source principal's.
  if (sourcePrincipal.uid !== source?.uid || typeof source.itemId !== "string" || !source.itemId) return refusedOutcome(opId, null, "not-respondent");

  // The request: from the input recorded for it (`frozen`, a parent claim's registration), or
  // from the source as it now reads. Either way a replay rebuilds the same request, so the
  // digest is the same; with a live read, a source that changed since is a mismatch (nothing
  // is done), and with frozen input C1 refuses the changed source and the operation is
  // cancelled cleanly.
  let input: FrozenSource;
  if (frozen) {
    input = frozen;
  } else {
    const x = (await db().doc(`users/${source.uid}/items/${source.itemId}`).get()).data();
    if (!x) return refusedOutcome(opId, null, "unknown-item");
    input = frozenSourceOf(source.itemId, x);
  }
  const S = input.session;
  if (typeof S !== "string" || !S) return refusedOutcome(opId, null, "not-session-source");
  const expectedRevision = input.expectedRevision;
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) return refusedOutcome(opId, null, "not-session-source");
  const sourceVersion = input.sourceVersion;
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 0) return refusedOutcome(opId, null, "source-version-unavailable");
  if (typeof input.taskId !== "string" || !input.taskId) return refusedOutcome(opId, null, "no-program");

  let view: OperationView;
  try {
    view = await client.register({
      opId,
      session: S,
      source: source.itemId,
      sourceVersion,
      expectedRevision: expectedRevision as number,
      proof,
      ...(proof.kind === "transfer" ? { recipient: destPrincipal } : {}),
    }, respondent);
    await hooks.after?.("C0", opId);
  } catch (err) {
    // The api's permanent refusal of C0 (nothing registered), or a local one before any call.
    if (err instanceof ContinuationCallError && !err.temporary) return refusedOutcome(opId, null, err.reason);
    throw err;
  }

  // C1's evidence: the source's canonical task, read now (only needed before C1).
  let evidence: TaskHead | null = null;
  if (view.state === "registered" && !(await readConsoleOp(view.namespace as any, opId))) {
    try {
      evidence = await readTask(input.taskId);
    } catch (err: any) {
      throw new ContinuationCallError("continuation-evidence-unavailable", { temporary: true, message: String(err?.message ?? err) });
    }
  }
  return advance({
    client,
    view,
    allocation: { sourcePrincipal, destPrincipal, sourceVersion, evidence: evidence as TaskHead, proof, freePlanUid },
    hooks,
    now,
  });
}

// Cancel a continuation the console started (before C4; after it, it is rolled forward), and
// finish its console half and settlement.
export async function cancelContinuation({ client, opId, reason = "requested", hooks = {}, now = Date.now }: {
  client: ContinuationClient;
  opId: string;
  reason?: string;
  hooks?: DriverHooks;
  now?: () => number;
}): Promise<ContinuationOutcome> {
  let { operation: view } = await client.status({ opId });
  if (view.state === "registered" || view.state === "prepared") {
    try {
      view = await client.cancel({ opId, namespace: view.namespace, reason });
      await hooks.after?.("cancel", opId);
    } catch (err) {
      if (!(err instanceof ContinuationCallError) || err.temporary) throw err;
      if (err.reason !== "past-point-of-no-return" && err.reason !== "operation-terminal") throw err;
      ({ operation: view } = await client.status({ opId }));
    }
  }
  return advance({ client, view, allocation: null, hooks, now });
}
