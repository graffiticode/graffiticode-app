// Parent claim orchestration for a free-plan workspace's L0182 survey responses
// (docs/respondent-sessions-proposal.md §4.4; graffiticode repo docs/c4-runtime-lifecycle.md
// §7 "Multi-item claims"). Not wired to the claim flow: the console's claim page and its
// GraphQL mutation still use claims.ts, which copies ordinary items and refuses a workspace
// holding any respondent-bound item, unchanged.
//
// SCOPE: L0182 responses only. A parent continues each of the workspace's respondent-bound
// items to the signed-in respondent, one child continuation each (continuation-driver.ts). It
// never copies ordinary items and never reports the workspace as claimed: its result says so.
//
// The parent, `continuation-claims/<sha256(actionId)>`, is registered ONCE and never written
// again. `actionId` is an opaque id the trusted frontend supplies and keeps across retries (not
// derived from any token, so renewing credentials doesn't make another claim). Registration
// binds it to the verified installation, the destination principal (the respondent's user),
// the source workspace (attested by a signed credential) and the logical request's digest; a
// reuse with other bindings is `claim-mismatch`. It also FREEZES the source list: each
// unexpired respondent-bound item of the workspace with its task, session, expected revision
// and content revision, and its child's opId, derived from the parent id and the item's full
// identity. Retries use exactly that input; an item added later isn't part of the claim. No
// bearer or claim token is stored, and the id grants no authority: every run presents the
// respondent's own verified credentials again.
//
// Child progress is separate, `.../children/<sha256(opId)>`: pending until a terminal outcome
// (completed, refused, cancelled), which is written once and never changed, so it survives
// later transfers of the destination. Before a refusal is recorded for a child whose operation
// the api registered, its cancellation, cleanup and settlement are finished. Temporary failures
// (the api, the auth service, the source's task unreadable) leave the child pending, for a retry.
// Unsupported items (a historical copy, a sessionless program, an unresolved session, no
// program) are refused with nothing created: no destination, session or assignment, and no
// legacy session is initialized or rewritten here. "Start a new response" is a separate action.

import { db } from "./db.js";
import { isRespondentBound, respondentSessionsEnabled, type TaskHead } from "./respondent-session.js";
import { attestedWorkspace } from "./lib/workspace-attestation.js";
import { ContinuationCallError, type ContinuationClient } from "./continuation-client.js";
import { INSTALLATION, type Principal } from "./continuation-console.js";
import { cancelContinuation, frozenSourceOf, runContinuation, type DriverHooks, type FrozenSource, type VerifiedRespondent } from "./continuation-driver.js";
import { canonicalJson, sha256 } from "./continuation-locks.js";

export const CLAIM_SCOPE = "l0182-responses";
export const CLAIM_SCOPE_NOTE = "Only this workspace's survey responses (L0182) are continued by this action; its other items are not claimed by it.";
const TERMINAL = ["completed", "refused", "cancelled"];

export type ClaimSource = { uid: string; itemId: string; opId: string } & FrozenSource;
export type ClaimRegistration = {
  actionId: string;
  scope: typeof CLAIM_SCOPE;
  installation: string;
  destPrincipal: Principal;
  workspace: string;
  digest: string;
  sources: ClaimSource[];
  createdAt: number;
};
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
export type ClaimResult =
  | { status: "refused"; reason: string }
  | {
      status: "complete" | "incomplete";
      actionId: string;
      scope: typeof CLAIM_SCOPE;
      note: string;
      workspace: string;
      destination: Principal;
      items: ChildOutcome[];
    };

const parentRef = (actionId: string) => db().doc(`continuation-claims/${sha256(actionId)}`);
const childRef = (actionId: string, opId: string) => parentRef(actionId).collection("children").doc(sha256(opId));

// The logical request: what was asked, independent of credentials and of the source list.
export const claimDigest = (b: { installation: string; destPrincipal: Principal; workspace: string }) =>
  sha256(canonicalJson({ kind: "claim", scope: CLAIM_SCOPE, installation: b.installation, destPrincipal: b.destPrincipal, workspace: b.workspace }));
// A child's opId: the parent and the source item's full identity (its owner and id).
export const childOpId = (actionId: string, source: { uid: string; itemId: string }) =>
  `claim-${sha256(canonicalJson({ parent: actionId, source: { uid: source.uid, itemId: source.itemId } }))}`;

// The parent: the existing registration (its bindings must match), or a new one with the
// workspace's respondent-bound items frozen, in ONE transaction, create-only.
async function register({ actionId, bindings, freePlanUid, now }: {
  actionId: string;
  bindings: { installation: string; destPrincipal: Principal; workspace: string };
  freePlanUid: string;
  now: number;
}): Promise<ClaimRegistration | { mismatch: true }> {
  const digest = claimDigest(bindings);
  const ref = parentRef(actionId);
  const items = db().collection(`users/${freePlanUid}/items`).where("freePlan", "==", true).where("sessionNamespace", "==", bindings.workspace);
  return db().runTransaction(async (tx) => {
    const existing = (await tx.get(ref)).data() as ClaimRegistration | undefined;
    if (existing) {
      const same = existing.actionId === actionId && existing.digest === digest && existing.installation === bindings.installation &&
        existing.workspace === bindings.workspace && canonicalJson(existing.destPrincipal) === canonicalJson(bindings.destPrincipal);
      return same ? existing : { mismatch: true as const };
    }
    const snap = await tx.get(items);
    const sources: ClaimSource[] = snap.docs
      .map(d => ({ id: d.id, data: d.data() }))
      .filter(({ data }) => !(typeof data.expiresAt === "number" && data.expiresAt <= now))
      .filter(({ data }) => isRespondentBound(data.lang))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(({ id, data }) => {
        const source = { uid: freePlanUid, itemId: id };
        return { ...source, opId: childOpId(actionId, source), ...frozenSourceOf(id, data) };
      });
    const registration: ClaimRegistration = { actionId, scope: CLAIM_SCOPE, ...bindings, digest, sources, createdAt: now };
    tx.create(ref, registration);
    return registration;
  });
}

// A child's terminal outcome, written once: a later write never replaces it.
async function recordTerminal(actionId: string, child: ChildOutcome): Promise<ChildOutcome> {
  const ref = childRef(actionId, child.opId);
  return db().runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data() as ChildOutcome | undefined;
    if (current && TERMINAL.includes(current.outcome)) return current;
    tx.set(ref, child);
    return child;
  });
}
async function recordPending(actionId: string, child: ChildOutcome) {
  const ref = childRef(actionId, child.opId);
  await db().runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data() as ChildOutcome | undefined;
    if (current && TERMINAL.includes(current.outcome)) return;
    tx.set(ref, child);
  });
}

// A refusal is final only once the operation the api may hold for it is finished: not
// registered at all, or terminal with its console half done and settled.
async function finishRefused(client: ContinuationClient, opId: string, hooks: DriverHooks) {
  let status;
  try {
    status = await client.status({ opId });
  } catch (err) {
    if (err instanceof ContinuationCallError && err.reason === "unknown-operation" && err.status !== null) return;
    throw err;
  }
  if (status.settlement?.settled) return;
  const out = await cancelContinuation({ client, opId, reason: "claim-refused", hooks });
  if (out.outcome === "completed") return out;
}

export async function claimResponses({
  client,
  actionId,
  respondent,
  freePlanUid,
  readTask,
  hooks = {},
  now = Date.now,
}: {
  client: ContinuationClient;
  // The trusted frontend's opaque, stable id for this claim action.
  actionId: string;
  // The signed-in respondent, from one verified console authentication, with the workspace's
  // signed credential.
  respondent: VerifiedRespondent;
  freePlanUid: string;
  // The source's canonical task (the trial account can read it).
  readTask: (taskId: string) => Promise<TaskHead>;
  hooks?: DriverHooks & { registered?: () => void | Promise<void>; child?: (opId: string) => void | Promise<void> };
  now?: () => number;
}): Promise<ClaimResult> {
  if (!respondentSessionsEnabled()) return { status: "refused", reason: "respondent-sessions-off" };
  if (typeof actionId !== "string" || !actionId || actionId.length > 256) return { status: "refused", reason: "claim-request-invalid" };
  if (typeof freePlanUid !== "string" || !freePlanUid) return { status: "refused", reason: "free-plan-uid-missing" };
  if (typeof respondent?.uid !== "string" || !respondent.uid) return { status: "refused", reason: "respondent-credential-missing" };
  if (respondent.uid === freePlanUid) return { status: "refused", reason: "claim-needs-user" };
  const workspace = await attestedWorkspace(respondent.workspaceCredential, respondent.workspace);
  if (!workspace) return { status: "refused", reason: "claim-workspace-unattested" };
  const bindings = { installation: INSTALLATION, destPrincipal: { kind: "user", uid: respondent.uid, installation: INSTALLATION } as Principal, workspace };

  const parent = await register({ actionId, bindings, freePlanUid, now: now() });
  if ("mismatch" in parent) return { status: "refused", reason: "claim-mismatch" };
  await hooks.registered?.();

  const items: ChildOutcome[] = [];
  for (const source of parent.sources) {
    const recorded = (await childRef(actionId, source.opId).get()).data() as ChildOutcome | undefined;
    if (recorded && TERMINAL.includes(recorded.outcome)) { items.push(recorded); continue; }
    await hooks.child?.(source.opId);
    const base = { opId: source.opId, itemId: source.itemId };
    try {
      const out = await runContinuation({
        client,
        opId: source.opId,
        source: { uid: source.uid, itemId: source.itemId },
        action: { kind: "claim", claimId: actionId },
        respondent,
        freePlanUid,
        readTask,
        hooks,
        now,
        frozen: { session: source.session, expectedRevision: source.expectedRevision, sourceVersion: source.sourceVersion, taskId: source.taskId },
      });
      if (out.outcome === "completed") {
        items.push(await recordTerminal(actionId, { ...base, outcome: "completed", destination: out.destination, revision: out.revision, namespace: out.namespace, at: now() }));
        continue;
      }
      // Refused or cancelled: anything the api registered for it is finished first.
      const finished = await finishRefused(client, source.opId, hooks);
      if (finished?.outcome === "completed") {
        // Past C4 before the refusal could take effect: it rolled forward.
        items.push(await recordTerminal(actionId, { ...base, outcome: "completed", destination: finished.destination, revision: finished.revision, namespace: finished.namespace, at: now() }));
        continue;
      }
      const reason = out.outcome === "refused" ? out.reason : out.reason ?? "cancelled";
      items.push(await recordTerminal(actionId, { ...base, outcome: out.outcome === "cancelled" ? "cancelled" : "refused", reason, namespace: out.namespace, at: now() }));
    } catch (err: any) {
      if (err instanceof ContinuationCallError && err.temporary) {
        const pending: ChildOutcome = { ...base, outcome: "pending", lastError: err.reason, at: now() };
        await recordPending(actionId, pending);
        items.push(pending);
        continue;
      }
      throw err;
    }
  }
  return {
    status: items.every(i => TERMINAL.includes(i.outcome)) ? "complete" : "incomplete",
    actionId,
    scope: CLAIM_SCOPE,
    note: CLAIM_SCOPE_NOTE,
    workspace: parent.workspace,
    destination: parent.destPrincipal,
    items,
  };
}

// The parent as recorded: its registration and each child's progress, without running anything.
export async function readClaim(actionId: string) {
  const parent = (await parentRef(actionId).get()).data() as ClaimRegistration | undefined;
  if (!parent) return null;
  const children = await Promise.all(parent.sources.map(async s => ((await childRef(actionId, s.opId).get()).data() as ChildOutcome | undefined) ?? { opId: s.opId, itemId: s.itemId, outcome: "pending" as const }));
  return { parent, children };
}

