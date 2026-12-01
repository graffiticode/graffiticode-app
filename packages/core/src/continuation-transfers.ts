// Transfer orchestration: a signed-in user continues one of their L0182 survey responses to
// another user (docs/respondent-sessions-proposal.md §4.4; graffiticode repo
// docs/c4-runtime-lifecycle.md §7). Not wired: no route, button or flow calls it.
//
// FULL USER PRINCIPALS ONLY. The sender is the verified respondent, a user (never the shared
// trial account, and never a free-plan workspace); the recipient is another existing user, never
// a system account (the trial or eval account).
//
// The transfer, `continuation-transfers/<sha256(actionId)>`, is registered ONCE and never
// written again. `actionId` is an opaque id the trusted frontend supplies and keeps across
// retries (not derived from any token, so renewing credentials doesn't make another transfer).
// Registration binds it to the installation, the sender's principal, the source item (its owner
// and id), the recipient's principal and the logical request's digest; a reuse with any other
// binding is `transfer-mismatch`, and nothing is done. It also FREEZES the source's input: its
// task, session, expected revision and content revision, judged by its CANONICAL task (the api's
// head of item.taskId, never the editable label) and validated then, before anything is
// registered with the api. The create-only transaction rechecks the source is still as read.
// Retries use exactly that input, so a source changed since is refused at C1 (`source-changed`)
// and cancelled cleanly. No bearer token is stored, and the id grants no authority: every run
// presents the sender's own verified credentials again.
//
// Not registered (nothing is recorded, so a retry decides afresh): an invalid request, a sender
// or recipient that isn't a full user, a source that isn't the sender's or isn't a survey
// response, the source's task unreadable (pending), a source that kept changing (pending).
// Registered and refused, with nothing registered at the api, no destination, no session and no
// assignment, and no historical session initialized or rewritten: a response whose label
// disagrees with its task (`language-mismatch`), no program (`no-program`), and one whose
// program doesn't carry its recorded session exactly once, or whose session isn't resolved
// (`not-session-source`).
//
// The outcome, `.../children/<sha256(opId)>`, follows continuation-orchestration.ts: pending
// until a terminal outcome, written once and never replaced (it survives retries and later
// transfers of the destination); an operation is finished or adopted only once this request was
// admitted to it (C0 in this attempt), and one the api holds for another request is never
// cancelled, advanced or recorded as this transfer's; refused credentials and temporary failures
// leave it pending, resumable. An operation the api already holds under the opId is reconciled
// first, by exact-digest replay; only a NEW operation waits (pending, nothing registered at the
// api) while another operation is continuing the source. The recipient's existence is checked
// in registration's transaction and again in C1's, which allocates the destination (authority
// publishes at C4); a refusal there finishes only this request's operation.

import { db } from "./db.js";
import { RESPONDENT_SESSION_FIELD, isRespondentBound, respondentSessionsEnabled, surveySessions, type TaskHead } from "./respondent-session.js";
import { ContinuationCallError, type ContinuationClient } from "./continuation-client.js";
import { INSTALLATION, type Principal } from "./continuation-console.js";
import { CREDENTIAL_REFUSALS, frozenSourceOf, type DriverHooks, type FrozenSource, type VerifiedRespondent } from "./continuation-driver.js";
import { canonicalJson, continuationOf, isHiddenDestination, sha256 } from "./continuation-locks.js";
import { isTerminal, recordPending, recordTerminal, runChild, type ChildOutcome } from "./continuation-orchestration.js";

export type TransferBindings = {
  installation: string;
  sourcePrincipal: Principal;
  source: { uid: string; itemId: string };
  destPrincipal: Principal;
};
export type TransferRegistration = TransferBindings & {
  actionId: string;
  digest: string;
  opId: string;
  // The canonical language of the source's task, and, for a source that can't be continued as
  // recorded, the reason (decided at registration, before anything is registered with the api).
  lang: string | null;
  refusal: string | null;
  frozen: FrozenSource;
  createdAt: number;
};
export type TransferResult =
  // Not registered: nothing was recorded or done.
  | { status: "refused"; reason: string }
  | { status: "pending"; reason: string }
  | {
      status: "complete" | "incomplete";
      // The attempt was stopped by its credentials (the sender's, or this service's): retry with
      // valid ones.
      error?: string;
      actionId: string;
      source: { uid: string; itemId: string };
      destination: Principal;
      item: ChildOutcome;
    };

const transferRef = (actionId: string) => db().doc(`continuation-transfers/${sha256(actionId)}`);
const outcomeRef = (actionId: string, opId: string) => transferRef(actionId).collection("children").doc(sha256(opId));

// The logical request: what was asked, independent of credentials and of the source's content.
export const transferDigest = (b: TransferBindings) =>
  sha256(canonicalJson({ kind: "transfer", installation: b.installation, sourcePrincipal: b.sourcePrincipal, source: b.source, destPrincipal: b.destPrincipal }));
// The transfer's opId: the action and the source item's full identity (its owner and id).
export const transferOpId = (actionId: string, source: { uid: string; itemId: string }) =>
  `transfer-${sha256(canonicalJson({ transfer: actionId, source: { uid: source.uid, itemId: source.itemId } }))}`;

const sameBindings = (r: TransferRegistration, actionId: string, digest: string, b: TransferBindings) =>
  r.actionId === actionId && r.digest === digest && r.installation === b.installation &&
  canonicalJson(r.sourcePrincipal) === canonicalJson(b.sourcePrincipal) && canonicalJson(r.source) === canonicalJson(b.source) &&
  canonicalJson(r.destPrincipal) === canonicalJson(b.destPrincipal);

// The accounts no person signs in as (writes.ts): never a sender or a recipient.
const systemUids = (freePlanUid: string) => [freePlanUid, process.env.FREE_PLAN_UID, process.env.EVAL_UID].filter((u): u is string => Boolean(u));

// The source as a transfer sees it: its canonical classification, from its task.
const classify = (itemId: string, data: any, head: TaskHead | null): { lang: string | null; refusal: string | null; frozen: FrozenSource } | null => {
  const lang = head ? head.lang : (data.lang ?? null);
  if (!isRespondentBound(lang)) return null;
  const frozen = frozenSourceOf(itemId, data);
  let refusal: string | null = null;
  if (!head) refusal = "no-program";
  else if (!isRespondentBound(data.lang)) refusal = "language-mismatch";
  else if (frozen.session === null || frozen.expectedRevision === null) refusal = "not-session-source";
  else {
    const sessions = surveySessions(head.code);
    if (!sessions || sessions.length !== 1 || sessions[0] !== frozen.session) refusal = "not-session-source";
  }
  return { lang: lang === null ? null : String(lang), refusal, frozen };
};

class SourceChanged extends Error {}
const sameSource = (a: any, b: any) =>
  Boolean(a && b) && a.taskId === b.taskId && (a.contentRevision ?? 0) === (b.contentRevision ?? 0) &&
  a[RESPONDENT_SESSION_FIELD] === b[RESPONDENT_SESSION_FIELD] && canonicalJson(a.continuedFrom ?? null) === canonicalJson(b.continuedFrom ?? null) &&
  a.lang === b.lang && isHiddenDestination(a) === isHiddenDestination(b);

async function register({ actionId, bindings, readTask, now }: {
  actionId: string;
  bindings: TransferBindings;
  readTask: (taskId: string) => Promise<TaskHead>;
  now: number;
}): Promise<TransferRegistration | { mismatch: true } | { refused: string } | { pending: string }> {
  const digest = transferDigest(bindings);
  const ref = transferRef(actionId);
  const existing = (await ref.get()).data() as TransferRegistration | undefined;
  if (existing) return sameBindings(existing, actionId, digest, bindings) ? existing : { mismatch: true };
  const itemRef = db().doc(`users/${bindings.source.uid}/items/${bindings.source.itemId}`);
  const recipientRef = db().doc(`users/${bindings.destPrincipal.uid}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = (await itemRef.get()).data();
    // Not the sender's, as an ordinary by-id read sees it.
    if (!read || isHiddenDestination(read)) return { refused: "unknown-item" };
    if (!(await recipientRef.get()).exists) return { refused: "recipient-unknown" };
    let head: TaskHead | null = null;
    if (typeof read.taskId === "string" && read.taskId) {
      try {
        head = await readTask(read.taskId);
      } catch {
        return { pending: "evidence-unavailable" };
      }
    }
    const c = classify(bindings.source.itemId, read, head);
    if (!c) return { refused: "transfer-not-applicable" };
    try {
      return await db().runTransaction(async (tx) => {
        const current = (await tx.get(ref)).data() as TransferRegistration | undefined;
        if (current) return sameBindings(current, actionId, digest, bindings) ? current : { mismatch: true as const };
        const [item, recipient] = await Promise.all([tx.get(itemRef), tx.get(recipientRef)]);
        // The recipient still exists as the request is bound to them (C1 checks again).
        if (!recipient.exists) return { refused: "recipient-unknown" };
        if (!sameSource(read, item.data())) throw new SourceChanged();
        const registration: TransferRegistration = {
          actionId, ...bindings, digest, opId: transferOpId(actionId, bindings.source), lang: c.lang, refusal: c.refusal, frozen: c.frozen, createdAt: now,
        };
        tx.create(ref, registration);
        return registration;
      });
    } catch (err) {
      if (!(err instanceof SourceChanged)) throw err;
    }
  }
  return { pending: "source-changing" };
}

export async function transferResponse({
  client,
  actionId,
  sender,
  itemId,
  recipientUid,
  freePlanUid,
  readTask,
  hooks = {},
  now = Date.now,
}: {
  client: ContinuationClient;
  // The trusted frontend's opaque, stable id for this transfer action.
  actionId: string;
  // The signed-in user sending their response, from one verified console authentication.
  sender: VerifiedRespondent;
  // The sender's item holding the response.
  itemId: string;
  recipientUid: string;
  freePlanUid: string;
  // The source's canonical task, read with the sender's authority.
  readTask: (taskId: string) => Promise<TaskHead>;
  hooks?: DriverHooks & { registered?: () => void | Promise<void> };
  now?: () => number;
}): Promise<TransferResult> {
  if (!respondentSessionsEnabled()) return { status: "refused", reason: "respondent-sessions-off" };
  if (typeof actionId !== "string" || !actionId || actionId.length > 256) return { status: "refused", reason: "transfer-request-invalid" };
  if (typeof freePlanUid !== "string" || !freePlanUid) return { status: "refused", reason: "free-plan-uid-missing" };
  if (typeof sender?.uid !== "string" || !sender.uid) return { status: "refused", reason: "respondent-credential-missing" };
  // Full user principals only: a sender with a workspace, or a system account, isn't one.
  if (systemUids(freePlanUid).includes(sender.uid) || (sender.workspace !== undefined && sender.workspace !== null)) {
    return { status: "refused", reason: "transfer-needs-user" };
  }
  if (typeof itemId !== "string" || !itemId || itemId.includes("/")) return { status: "refused", reason: "transfer-request-invalid" };
  if (typeof recipientUid !== "string" || !recipientUid || recipientUid.includes("/")) return { status: "refused", reason: "transfer-request-invalid" };
  if (systemUids(freePlanUid).includes(recipientUid)) return { status: "refused", reason: "recipient-unsupported" };
  if (recipientUid === sender.uid) return { status: "refused", reason: "transfer-request-invalid" };
  const bindings: TransferBindings = {
    installation: INSTALLATION,
    sourcePrincipal: { kind: "user", uid: sender.uid, installation: INSTALLATION },
    source: { uid: sender.uid, itemId },
    destPrincipal: { kind: "user", uid: recipientUid, installation: INSTALLATION },
  };

  const reg = await register({ actionId, bindings, readTask, now: now() });
  if ("mismatch" in reg) return { status: "refused", reason: "transfer-mismatch" };
  if ("refused" in reg) return { status: "refused", reason: reg.refused };
  if ("pending" in reg) return { status: "pending", reason: reg.pending };
  await hooks.registered?.();

  const ref = outcomeRef(actionId, reg.opId);
  const result = (item: ChildOutcome, error?: string): TransferResult => ({
    status: isTerminal(item) ? "complete" : "incomplete",
    ...(error ? { error } : {}),
    actionId,
    source: reg.source,
    destination: reg.destPrincipal,
    item,
  });
  const recorded = (await ref.get()).data() as ChildOutcome | undefined;
  if (isTerminal(recorded)) return result(recorded);
  if (reg.refusal) {
    return result(await recordTerminal(ref, { opId: reg.opId, itemId: reg.source.itemId, outcome: "refused", reason: reg.refusal, namespace: null, at: now() }));
  }
  const pending = async (reason: string, error?: string) => {
    const item: ChildOutcome = { opId: reg.opId, itemId: reg.source.itemId, outcome: "pending", lastError: reason, at: now() };
    await recordPending(ref, item);
    return result(item, error);
  };
  // An operation the api already holds under this opId is reconciled first, by replaying C0
  // with this request's exact digest (runChild): if it is this request's, whatever it reached is
  // finished and recorded, whoever holds the source now; if not, it is never touched.
  let known: boolean;
  try {
    await client.status({ opId: reg.opId });
    known = true;
  } catch (err) {
    if (!(err instanceof ContinuationCallError)) throw err;
    if (err.reason === "unknown-operation" && err.status !== null) known = false;
    else if (CREDENTIAL_REFUSALS.has(err.reason)) return pending(err.reason, err.reason);
    else if (err.temporary) return pending(err.reason);
    else throw err;
  }
  // A new operation for a source another operation is continuing right now: wait, registering
  // nothing at the api, so the transfer stays resumable once that operation is settled. (One that
  // takes the lock after this check is refused at C1, `item-locked`; the other operation is never
  // touched.)
  if (!known) {
    const lock = continuationOf((await db().doc(`users/${reg.source.uid}/items/${reg.source.itemId}`).get()).data());
    if (lock?.state === "continuing" && lock.opId !== reg.opId) return pending("source-continuing");
  }
  const run = await runChild({
    client, ref, opId: reg.opId, source: reg.source, action: { kind: "transfer", recipient: reg.destPrincipal },
    respondent: sender, freePlanUid, readTask, frozen: reg.frozen, hooks, now, cancelReason: "transfer-refused",
  });
  return result(run.item, run.attemptError);
}

// The transfer as recorded: its registration and its outcome, without running anything.
export async function readTransfer(actionId: string) {
  const reg = (await transferRef(actionId).get()).data() as TransferRegistration | undefined;
  if (!reg) return null;
  const outcome = ((await outcomeRef(actionId, reg.opId).get()).data() as ChildOutcome | undefined) ?? { opId: reg.opId, itemId: reg.source.itemId, outcome: "pending" as const };
  return { registration: reg, outcome };
}
