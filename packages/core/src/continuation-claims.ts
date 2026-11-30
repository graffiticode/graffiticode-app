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
// unexpired item of the workspace whose CANONICAL task (the api's head of item.taskId, never
// the editable label) is respondent-bound, with its task, session, expected revision and
// content revision, and its child's opId, derived from the parent id and the item's full
// identity. Each source's recorded program is validated then, before anything is registered
// with the api: one that doesn't carry its recorded session exactly once is refused there.
// A task that can't be read leaves the claim unregistered (pending). Retries use exactly that input; an item added later isn't part of the claim. No
// bearer or claim token is stored, and the id grants no authority: every run presents the
// respondent's own verified credentials again.
//
// An operation under a child's opId is finished or adopted only once this request was admitted
// to it (C0 accepted its digest): one the api holds for another request is never cancelled,
// advanced or recorded as this claim's. A refusal of the attempt's credentials stops the
// attempt and leaves its children pending; it never refuses a source.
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
import { RESPONDENT_SESSION_FIELD, isRespondentBound, respondentSessionsEnabled, surveySessions, type TaskHead } from "./respondent-session.js";
import { attestedWorkspace } from "./lib/workspace-attestation.js";
import { ContinuationCallError, type ContinuationClient } from "./continuation-client.js";
import { INSTALLATION, type Principal } from "./continuation-console.js";
import { CREDENTIAL_REFUSALS, cancelContinuation, frozenSourceOf, runContinuation, type DriverHooks, type FrozenSource, type VerifiedRespondent } from "./continuation-driver.js";
import { canonicalJson, sha256 } from "./continuation-locks.js";

export const CLAIM_SCOPE = "l0182-responses";
export const CLAIM_SCOPE_NOTE = "Only this workspace's survey responses (L0182) are continued by this action; its other items are not claimed by it.";
const TERMINAL = ["completed", "refused", "cancelled"];

// A frozen source: its identity, its child's opId, the recorded input, the canonical language
// of its task, and, for one that can't be continued as recorded, the reason (decided at
// registration from the canonical program, before anything is registered with the api).
export type ClaimSource = { uid: string; itemId: string; opId: string; lang: string | null; refusal: string | null } & FrozenSource;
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
  // Not registered yet: a source's task couldn't be read, or the workspace kept changing.
  | { status: "pending"; reason: string }
  | {
      status: "complete" | "incomplete";
      // An attempt stopped by its credentials (the respondent's, or this service's): retry with
      // valid ones; no source was refused for it.
      error?: string;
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

// The parent: the existing registration (its bindings must match), or a new one. A new one
// classifies the workspace's unexpired items by their CANONICAL task (the api's head of
// item.taskId, never the editable label), freezes the respondent-bound ones, and validates
// each one's program against its recorded session, all before anything is registered with the
// api. Evidence that can't be read leaves the claim unregistered (pending). The freeze is
// committed in one create-only transaction that rechecks every source is still as read.
class WorkspaceChanged extends Error {}
const sameBindings = (existing: ClaimRegistration, actionId: string, digest: string, b: { installation: string; destPrincipal: Principal; workspace: string }) =>
  existing.actionId === actionId && existing.digest === digest && existing.installation === b.installation &&
  existing.workspace === b.workspace && canonicalJson(existing.destPrincipal) === canonicalJson(b.destPrincipal);

const classify = (id: string, data: any, head: TaskHead | null) => {
  // No program at all: only the label can say it is a response.
  const lang = head ? head.lang : (data.lang ?? null);
  if (!isRespondentBound(lang)) return null;
  const frozen = frozenSourceOf(id, data);
  let refusal: string | null = null;
  if (!head) refusal = "no-program";
  // A response whose label says otherwise: listed, never silently left out, and refused as the
  // foundation refuses writes to it (respondent-session.ts governedWrite).
  else if (!isRespondentBound(data.lang)) refusal = "language-mismatch";
  else if (frozen.session === null || frozen.expectedRevision === null) refusal = "not-session-source";
  else {
    const sessions = surveySessions(head.code);
    if (!sessions || sessions.length !== 1 || sessions[0] !== frozen.session) refusal = "not-session-source";
  }
  return { lang: lang === null ? null : String(lang), refusal, frozen };
};

async function register({ actionId, bindings, freePlanUid, readTask, now }: {
  actionId: string;
  bindings: { installation: string; destPrincipal: Principal; workspace: string };
  freePlanUid: string;
  readTask: (taskId: string) => Promise<TaskHead>;
  now: number;
}): Promise<ClaimRegistration | { mismatch: true } | { pending: string }> {
  const digest = claimDigest(bindings);
  const ref = parentRef(actionId);
  const existing = (await ref.get()).data() as ClaimRegistration | undefined;
  if (existing) return sameBindings(existing, actionId, digest, bindings) ? existing : { mismatch: true };
  const query = db().collection(`users/${freePlanUid}/items`).where("freePlan", "==", true).where("sessionNamespace", "==", bindings.workspace);
  const unexpired = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => docs.filter(d => !(typeof d.data().expiresAt === "number" && d.data().expiresAt <= now));
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = unexpired((await query.get()).docs);
    const heads = new Map<string, TaskHead | null>();
    for (const d of read) {
      const taskId = d.data().taskId;
      if (typeof taskId !== "string" || !taskId) { heads.set(d.id, null); continue; }
      try {
        heads.set(d.id, await readTask(taskId));
      } catch {
        return { pending: "evidence-unavailable" };
      }
    }
    try {
      return await db().runTransaction(async (tx) => {
        const current = (await tx.get(ref)).data() as ClaimRegistration | undefined;
        if (current) return sameBindings(current, actionId, digest, bindings) ? current : { mismatch: true as const };
        // Every source still as its evidence was read: the same items, tasks and revisions.
        const now2 = unexpired((await tx.get(query)).docs);
        const before = new Map(read.map(d => [d.id, d.data()]));
        if (now2.length !== read.length || now2.some(d => {
          const was = before.get(d.id);
          return !was || was.taskId !== d.data().taskId || (was.contentRevision ?? 0) !== (d.data().contentRevision ?? 0) ||
            was[RESPONDENT_SESSION_FIELD] !== d.data()[RESPONDENT_SESSION_FIELD];
        })) throw new WorkspaceChanged();
        const sources: ClaimSource[] = [];
        for (const d of [...now2].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
          const c = classify(d.id, d.data(), heads.get(d.id) ?? null);
          if (!c) continue;
          const source = { uid: freePlanUid, itemId: d.id };
          sources.push({ ...source, opId: childOpId(actionId, source), lang: c.lang, refusal: c.refusal, ...c.frozen });
        }
        const registration: ClaimRegistration = { actionId, scope: CLAIM_SCOPE, ...bindings, digest, sources, createdAt: now };
        tx.create(ref, registration);
        return registration;
      });
    } catch (err) {
      if (!(err instanceof WorkspaceChanged)) throw err;
    }
  }
  return { pending: "workspace-changing" };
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

// Refusals of the attempt's credentials (continuation-driver.ts), never about a source: the
// attempt stops, its children stay pending, and a retry with valid credentials resumes.
const ATTEMPT_REFUSALS = CREDENTIAL_REFUSALS;

// After a refusal: what the api holds for the opId. Only an operation this claim's request was
// ADMITTED to (C0 accepted this request's digest, in this attempt) is finished or adopted here:
// cancelled, cleaned up and settled, or, past C4, recorded as completed. An operation under
// the opId that this request doesn't match (`operation-mismatch`) is someone else's, and is
// never touched or adopted; recovery handles it on its own terms.
async function settleRefused(client: ContinuationClient, opId: string, admitted: boolean, hooks: DriverHooks):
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
  const out = await cancelContinuation({ client, opId, reason: "claim-refused", hooks });
  return out.outcome === "completed" ? { completed: { destination: out.destination, revision: out.revision, namespace: out.namespace } } : {};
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

  const parent = await register({ actionId, bindings, freePlanUid, readTask, now: now() });
  if ("mismatch" in parent) return { status: "refused", reason: "claim-mismatch" };
  if ("pending" in parent) return { status: "pending", reason: parent.pending };
  await hooks.registered?.();

  const items: ChildOutcome[] = [];
  let attemptError: string | undefined;
  for (const source of parent.sources) {
    const recorded = (await childRef(actionId, source.opId).get()).data() as ChildOutcome | undefined;
    if (recorded && TERMINAL.includes(recorded.outcome)) { items.push(recorded); continue; }
    const base = { opId: source.opId, itemId: source.itemId };
    // Stopped by its credentials: the rest wait for the next attempt, unrun.
    if (attemptError) { items.push(recorded ?? { ...base, outcome: "pending" }); continue; }
    // Refused at registration from its canonical program: nothing is registered for it.
    if (source.refusal) {
      items.push(await recordTerminal(actionId, { ...base, outcome: "refused", reason: source.refusal, namespace: null, at: now() }));
      continue;
    }
    await hooks.child?.(source.opId);
    let admitted = false;
    const tracking: DriverHooks = { ...hooks, after: async (step, opId) => { if (step === "C0") admitted = true; await hooks.after?.(step, opId); } };
    try {
      const out = await runContinuation({
        client,
        opId: source.opId,
        source: { uid: source.uid, itemId: source.itemId },
        action: { kind: "claim", claimId: actionId },
        respondent,
        freePlanUid,
        readTask,
        hooks: tracking,
        now,
        frozen: { session: source.session, expectedRevision: source.expectedRevision, sourceVersion: source.sourceVersion, taskId: source.taskId },
      });
      if (out.outcome === "completed") {
        items.push(await recordTerminal(actionId, { ...base, outcome: "completed", destination: out.destination, revision: out.revision, namespace: out.namespace, at: now() }));
        continue;
      }
      if (out.outcome === "refused" && ATTEMPT_REFUSALS.has(out.reason)) {
        attemptError = out.reason;
        const pending: ChildOutcome = { ...base, outcome: "pending", lastError: out.reason, at: now() };
        await recordPending(actionId, pending);
        items.push(pending);
        continue;
      }
      // Refused or cancelled: what this request was admitted to is finished first.
      const { completed } = await settleRefused(client, source.opId, admitted, tracking);
      if (completed) {
        items.push(await recordTerminal(actionId, { ...base, outcome: "completed", ...completed, at: now() }));
        continue;
      }
      const reason = out.outcome === "refused" ? out.reason : out.reason ?? "cancelled";
      items.push(await recordTerminal(actionId, { ...base, outcome: out.outcome === "cancelled" ? "cancelled" : "refused", reason, namespace: out.namespace, at: now() }));
    } catch (err: any) {
      // Temporary, or the caller's credentials refused at a later step: pending, the operation
      // left as it is for a retry.
      if (err instanceof ContinuationCallError && (err.temporary || ATTEMPT_REFUSALS.has(err.reason))) {
        if (ATTEMPT_REFUSALS.has(err.reason)) attemptError = err.reason;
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
    ...(attemptError ? { error: attemptError } : {}),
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

