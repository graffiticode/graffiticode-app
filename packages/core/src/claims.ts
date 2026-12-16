// Moved from pages/api/resolvers.ts (Phase 1: untangle inside the console).
import { UNVIEWED_FIELD, isRenderableCopy, readMarksFence, newUnmarkedFields, markedCopyMark } from "./marks.js";
import { randomUUID } from "crypto";
import { getFirestore } from "./utils/db/index.js";
import { getApiTask } from "./lib/api.js";
import { freePlanItemTtlMs } from "./lib/free-plan-context.js";
import { adoptSiblingWorkspace } from "./lib/workspace-adoption.js";
import { mintSessionToken, isSessionTokenConfigured } from "./lib/free-plan-session-token.js";
import { mintClaimToken } from "./lib/claim-token.js";
import { db } from "./db.js";
import { assertCanAuthor } from "./access.js";
import { freePlanEnforced } from "./lib/account-access.js";
import { accountFirstCompletion, billingRefs, type BillingEvent } from "./billing.js";
import { processEffectsFor, recordEffect } from "./effects.js";
import { emitEvent } from "./lib/funnel-events.js";
import {
  RESPONDENT_SESSION_FIELD, isRespondentBound, refusal, respondentSessionsEnabled, surveySessions, taskHead, withoutRespondentSession,
} from "./respondent-session.js";
import type { AuthArg } from "./types.js";

/**
 * Look up a sibling item and adopt its workspace.
 *
 * The decision rules live in lib/workspace-adoption.ts so they can be asserted
 * without a database (this module opens Firestore at import time). Only the
 * lookup is here.
 *
 * Best-effort by design: an unknown, expired, or unreadable id leaves the caller
 * in their own workspace rather than failing the create. The id arrives as a hint
 * from a model, and a stale hint must never cost the user their item.
 */
export async function adoptWorkspaceFromSibling(
  auth: AuthArg,
  siblingId?: string,
): Promise<void> {
  if (!auth.freePlan || !siblingId) return;
  try {
    const doc = await db().doc(`users/${auth.uid}/items/${siblingId}`).get();
    if (!doc.exists) return;
    adoptSiblingWorkspace(auth, doc.data());
  } catch (err) {
    console.error("adoptWorkspaceFromSibling()", "ERROR", err);
  }
}

/**
 * Free-plan-only response fields: a signed workspace token the client sends back
 * so its next call stays in this workspace, and a claim token addressing this
 * workspace's items. Both derive from the EFFECTIVE namespace, i.e. after any
 * adoption above.
 *
 * Best-effort — a missing salt degrades to no tokens (the item still returns)
 * rather than failing the whole mutation, matching how the MCP server has always
 * treated an unconfigured salt.
 */
export async function freePlanTokens(
  auth: AuthArg,
): Promise<{ workspace?: string; claimToken?: string }> {
  if (!auth.freePlan || !auth.sessionNamespace || !isSessionTokenConfigured()) return {};
  const payload = {
    sessionNamespace: auth.sessionNamespace,
    sessionUuid: auth.sessionUuid || auth.sessionNamespace,
  };
  try {
    const [workspace, claimToken] = await Promise.all([
      mintSessionToken(payload),
      mintClaimToken(payload),
    ]);
    return { workspace, claimToken };
  } catch (err) {
    console.error("freePlanTokens()", "ERROR", err);
    return {};
  }
}

/**
 * Claim token for a specific workspace, without granting the workspace itself.
 * Used on read paths, where the reader may legitimately need to save an item it
 * can see but must not be enrolled into that item's workspace.
 */
export async function freePlanClaimTokenFor(
  auth: AuthArg,
  namespace: unknown,
): Promise<{ claimToken?: string }> {
  if (!auth.freePlan || typeof namespace !== "string" || !namespace) return {};
  if (!isSessionTokenConfigured()) return {};
  try {
    const claimToken = await mintClaimToken({
      sessionNamespace: namespace,
      sessionUuid: auth.sessionUuid || namespace,
    });
    return { claimToken };
  } catch (err) {
    console.error("freePlanClaimTokenFor()", "ERROR", err);
    return {};
  }
}

export function freePlanItemFields(auth: AuthArg, now = Date.now()) {
  return {
    freePlan: true,
    sessionNamespace: auth.sessionNamespace,
    expiresAt: now + freePlanItemTtlMs(),
  };
}

// Structured claim funnel event → Cloud Logging. Claims run in the console (not
// the MCP server), so failures never reach the mcp_tool stream and Firestore only
// records successes — this is the only signal the funnel report has for the
// anonymous→account (north-star #1) step. Best-effort; never breaks a claim.
/**
 * The claim link was OPENED — the step between "agent surfaced a claim link" and
 * "items transferred", which until now left no trace at all. Firestore only ever
 * recorded successful claims, so a link that was clicked and abandoned (or never
 * clicked) was indistinguishable from one that was never issued, and the middle
 * of the anonymous→account funnel could not be measured.
 *
 * `src` attributes the click to where the link was surfaced: "chat" (the
 * claim_url an agent prints) vs "footer" (the render-host's Claim button on
 * view_url). Those two convert very differently and the copy for each is tuned
 * separately, so a blended rate is not actionable.
 */
/**
 * The pre-sign-in claim funnel: three stages, one shape.
 *
 *   claim_view             the claim link was opened
 *   claim_auth_shown       the sign-in dialog was put in front of them
 *   claim_email_submitted  they entered an address and asked for a code
 *
 * All three fire before an account exists, so none can ride the authenticated
 * GraphQL path, and together they are the only view we have of WHERE a claim is
 * abandoned. That distinction is the point: a drop between view and auth_shown
 * is a page that failed to render something; a drop between auth_shown and
 * email_submitted is the ask itself being declined, which is a copy and
 * positioning problem and not a bug. Before these existed the two were
 * indistinguishable — establishing which one had happened meant cross-checking
 * the auth service's request log in a different GCP project, and only because
 * someone thought to look.
 *
 * `claim_email_submitted` NEVER carries the address. What the funnel needs to
 * know is that someone got that far; the address itself is the user's, is not
 * needed to answer the question, and would turn a counter into personal data.
 * The attempt is recorded even when the send subsequently fails, so a repeated
 * submission in one visit reads as a delivery problem rather than vanishing.
 */
export type ClaimStage = "view" | "auth_shown" | "email_submitted";

export const CLAIM_STAGE_EVENTS: Record<ClaimStage, string> = {
  view: "claim_view",
  auth_shown: "claim_auth_shown",
  email_submitted: "claim_email_submitted",
};

export function logClaimStage(fields: { stage: ClaimStage; session: string; src: string; agent?: string }) {
  try {
    console.log(JSON.stringify({
      ev: CLAIM_STAGE_EVENTS[fields.stage],
      t: new Date().toISOString(),
      session: fields.session,
      src: fields.src,
      // Coarse host bucket (claude-code | codex-cli | openai | …), never a raw
      // client name. Absent on events from before 2026-11-15.
      ...(fields.agent ? { agent: fields.agent } : {}),
    }));
  } catch {
    // ignore
  }
}

/**
 * `claim_id` and `items` are what make a claim joinable to the rest of an item's
 * life. The MCP stream logs an item id at create and on every update; without the
 * ids here, a claim could only be matched to a session, so "this specific item was
 * made, revised twice, then claimed" was not a question the logs could answer.
 *
 * `items` carries the SOURCE (free-plan) ids — the ones the MCP server logged —
 * paired with the new ids in the account, since a claim copies rather than moves.
 * Capped: a claim of hundreds of items is a report, not an event.
 */
export const CLAIM_ITEMS_LOGGED_MAX = 50;

export function logClaimEvent(fields: {
  outcome: "ok" | "error";
  transferred?: number;
  session: string;
  err?: string;
  claimId?: string;
  items?: { from: string; to: string }[];
}) {
  try {
    console.log(JSON.stringify({
      ev: "claim",
      t: new Date().toISOString(),
      outcome: fields.outcome,
      session: fields.session,
      claim_id: fields.claimId,
      transferred: fields.transferred,
      items: fields.items?.slice(0, CLAIM_ITEMS_LOGGED_MAX),
      items_truncated:
        fields.items && fields.items.length > CLAIM_ITEMS_LOGGED_MAX ? fields.items.length : undefined,
      err: fields.err ? fields.err.slice(0, 300) : undefined,
    }));
  } catch {
    // ignore
  }
}

// How the claim copies one item, with RESPONDENT_SESSIONS on (docs/respondent-sessions-transition.md).
// Decided from the item's CANONICAL task (the api's head of item.taskId, read with the trial
// account's authority), never its cached code or its label alone:
//   - ordinary: neither the task nor the label is a survey response. Copied as before.
//   - a survey response whose session is demonstrated keeps it ("session-kept"): its stored
//     session is the one session its program carries, or, with none stored, its program carries
//     its own id once (as a revision would establish it), or it has no program yet (its own id).
//   - any other survey response is copied WITHOUT a session and reported, so no new identity is
//     drawn for it and revisions of the copy stay refused, as they are for the source:
//     "historical-copy" (its program carries another item's session), "sessionless" (none),
//     "unresolved" (not one supported survey, or several sessions), "not-session-source" (its
//     stored session isn't the one its program carries).
// Uncertain evidence refuses the whole claim (RespondentSessionRefused), before anything is copied:
//   - the task can't be read                          respondent-session-program-unavailable
//   - the label and the task disagree about a survey  respondent-session-language-mismatch
//   - a cached program with no task to prove it        respondent-session-unverified
export type ClaimDisposition = "session-kept" | "historical-copy" | "sessionless" | "unresolved" | "not-session-source";
export type ClaimPlan =
  | { kind: "ordinary" }
  | { kind: "survey"; session: string | null; disposition: ClaimDisposition; code: unknown };
// A survey response the claim copied, and what became of its session.
export type ClaimSessionReport = { id: string; sourceId: string; disposition: ClaimDisposition };

export async function claimPlan(sourceId: string, data: any, trialAuth: AuthArg): Promise<ClaimPlan> {
  const labelBound = isRespondentBound(data?.lang);
  const stored = data?.[RESPONDENT_SESSION_FIELD];
  const hasStored = stored !== undefined && stored !== null;
  if (typeof data?.taskId !== "string" || !data.taskId) {
    if (data?.code !== undefined && data?.code !== null) throw refusal("respondent-session-unverified");
    if (!labelBound) return { kind: "ordinary" };
    // No program yet: nothing answered; its session is its own (or the one it already holds).
    if (hasStored && (typeof stored !== "string" || !stored)) return { kind: "survey", session: null, disposition: "not-session-source", code: null };
    return { kind: "survey", session: hasStored ? stored : sourceId, disposition: "session-kept", code: null };
  }
  let head;
  try {
    head = await taskHead(data.taskId, trialAuth);
  } catch {
    throw refusal("respondent-session-program-unavailable");
  }
  const taskBound = isRespondentBound(head.lang);
  if (taskBound !== labelBound) throw refusal("respondent-session-language-mismatch");
  if (!taskBound) return { kind: "ordinary" };
  const without = (disposition: ClaimDisposition): ClaimPlan => ({ kind: "survey", session: null, disposition, code: head.code });
  const carried = surveySessions(head.code);
  if (carried === null || carried.length > 1) return without("unresolved");
  if (carried.length === 0) return without("sessionless");
  const [S] = carried;
  if (hasStored) return stored === S ? { kind: "survey", session: S, disposition: "session-kept", code: head.code } : without("not-session-source");
  return S === sourceId ? { kind: "survey", session: S, disposition: "session-kept", code: head.code } : without("historical-copy");
}

// Which account claimed a trial item, and the copy it made. One document per
// source item, so a claim is first-come and a retry finds what was already done.
export const CLAIM_MARKERS = "itemClaims";
function claimMarkerRef(sourceItemId: string) {
  return db().collection(CLAIM_MARKERS).doc(sourceItemId);
}

export async function claimFreePlanSession({
  auth,
  trialAuth,
  sessionNamespace,
  sessionUuid,
}: {
  auth: AuthArg;
  trialAuth: AuthArg;
  sessionNamespace: string;
  sessionUuid: string;
}) {
  const now = Date.now();
  // One id for this whole claim, stamped on every doc it creates and logged with
  // it. Without it a claimed item can be traced back to a session but not to the
  // single act that moved it, and a session that claims four times (which the
  // logs show happening) collapses into one indistinguishable blur. Declared
  // outside the try so a failed claim is still identifiable in the logs.
  const claimId = randomUUID();

  try {
  // Saving trial work is authoring: with FREE_PLAN_ENFORCEMENT on, an account
  // without paid access is refused here, before anything is read or copied, so
  // the session's items stay claimable. Off, this reads and refuses nothing.
  await assertCanAuthor(auth, "claim");

  // With enforcement on, each newly saved item counts once against the
  // claimer's allowance (the price sheet's "a temporary item that becomes
  // permanent"). Off, claims stay uncounted as before.
  const counting = freePlanEnforced() && !auth.freePlan;

  const snapshot = await db()
    .collection(`users/${trialAuth.uid}/items`)
    .where("freePlan", "==", true)
    .where("sessionNamespace", "==", sessionNamespace)
    .get();

  // Each source item is claimed at most once. The marker lives in its own
  // collection, keyed by the source id, so the trial's items are only read. A
  // retry, an overlapping request or a second claim of the same session copies
  // only what hasn't been claimed; the claimer's earlier copies are returned
  // again so the claim page can still open them.
  const liveDocs = snapshot.docs.filter((doc) => {
    const data = doc.data();
    return !(typeof data.expiresAt === "number" && data.expiresAt <= now);
  });
  const claimed = new Map<string, any>();
  if (liveDocs.length > 0) {
    const markers = await db().getAll(...liveDocs.map((doc) => claimMarkerRef(doc.id)));
    for (const m of markers) if (m.exists) claimed.set(m.id, m.data());
  }

  // With RESPONDENT_SESSIONS on, every item is classified from its canonical task before
  // anything is copied (claimPlan): a survey response keeps its demonstrated session, or is
  // copied without one and reported; uncertain evidence refuses the whole claim, with nothing
  // copied. With it off, every item is copied as before, never carrying a session.
  const plans = new Map<string, ClaimPlan>();
  if (respondentSessionsEnabled()) {
    for (const doc of liveDocs) {
      if (claimed.has(doc.id)) continue;
      plans.set(doc.id, await claimPlan(doc.id, doc.data(), trialAuth));
    }
  }
  const sessions: ClaimSessionReport[] = [];

  let transferred = 0;
  const items: { id: string; lang: string; created: number }[] = [];
  const claimedPairs: { from: string; to: string }[] = [];
  // An earlier claim of this item by the same account: return that copy.
  const returnEarlier = (marker: any) => {
    if (marker?.uid === auth.uid && typeof marker.itemId === "string") {
      items.push({ id: marker.itemId, lang: String(marker.lang || ""), created: Number(marker.at) || 0 });
    }
  };
  for (const doc of liveDocs) {
    const data = doc.data();
    if (claimed.has(doc.id)) {
      returnEarlier(claimed.get(doc.id));
      continue;
    }

    // The lazy repost in getItem/getItems needs an accurate AST. The taskId on
    // the doc is authoritative (api.graffiticode.org owns the canonical task),
    // so prefer fetching code fresh through trial auth over trusting the
    // Firestore-stored copy, which can drift if updateItem misses a write.
    const plan = plans.get(doc.id);
    let code: any = data.code ?? null;
    if (plan?.kind === "survey") {
      // The program its classification read: the copy carries exactly what was checked.
      code = plan.code;
    } else if (data.taskId) {
      try {
        const apiTask = await getApiTask({ id: data.taskId, auth: trialAuth });
        const taskData = apiTask?.[0] || apiTask;
        if (taskData?.code !== undefined && taskData?.code !== null) {
          code = taskData.code;
        }
      } catch (err) {
        console.error("claimFreePlanSession(): failed to fetch task code", doc.id, err);
      }
    }

    const targetRef = db().collection(`users/${auth.uid}/items`).doc();
    const newId = targetRef.id;
    const timestamp = Date.now();

    // Never the source's respondent session: continuing one is a rebinding, not a copy.
    const claimedItem: Record<string, any> = {
      ...withoutRespondentSession(data),
      id: newId,
      taskId: null, // triggers lazy repost in getItem/getItems under the new uid
      claimedFrom: sessionUuid,
      // The workspace this item actually came from — recorded explicitly rather
      // than left to be re-derived by hashing `claimedFrom`. Since workspace
      // adoption, the claim token's sessionUuid is whichever session happened to
      // present the token, which is not necessarily the session whose hash
      // equals the workspace the items live in. Re-hashing the uuid therefore
      // yields the wrong namespace and the funnel report loses the join back to
      // the originating session's events.
      claimedFromNamespace: sessionNamespace,
      // The claim that produced this doc — the same id logged on the claim event,
      // so an item in the console can be walked back to its MCP lifecycle.
      claimId,
      // Surface claimed items in the default /items view (which filters to
      // client=='console'). Provenance is preserved in `claimedFrom`.
      client: "console",
      created: timestamp,
      updated: timestamp,
    };
    delete claimedItem.freePlan;
    delete claimedItem.sessionNamespace;
    delete claimedItem.expiresAt;
    delete claimedItem.app; // legacy field; new items use `client` only
    delete claimedItem.lastClientSave; // a save receipt belongs to the console that saved
    delete claimedItem.unmarkSeq; // marks belong to the holder: set below
    delete claimedItem.unmarkSource;
    delete claimedItem[UNVIEWED_FIELD];
    claimedItem.mark = markedCopyMark(claimedItem.mark);
    if (code !== null) {
      claimedItem.code = code;
    } else {
      delete claimedItem.code;
    }
    // Not yet seen in this account's console: unmarked, when the copy has a program to
    // re-post (a claimed failed generation, with none, is never listed). Written in a
    // transaction that reads the marks fence (marks.ts).
    const unmarked = isRenderableCopy({ code });
    // A survey response keeps its demonstrated session: the copy is the same respondent's
    // response under a new holder (holding it doesn't make the holder its author).
    if (plan?.kind === "survey" && plan.session !== null) claimedItem[RESPONDENT_SESSION_FIELD] = plan.session;

    const lang = String(data.lang || "");
    if (counting) {
      // Counted here, once; recordBillableItem skips billed items and claim
      // copies, so the lazy repost under this account doesn't count it again.
      claimedItem.billed = true;
      claimedItem.billedTaskId = null;
      claimedItem.billedAt = timestamp;
      claimedItem.billedBy = "claim";
    }
    // The creator's accounting only: a sponsored language's sponsor was charged
    // when the trial item was made, and is not charged again for saving it.
    const refs = counting ? { ...billingRefs({ uid: auth.uid, lang }), sponsorUid: null, sponsorUser: null, sponsorUsage: null } : null;
    const markerRef = claimMarkerRef(doc.id);
    // The copy, its claim marker and (when counting) the usage row, the counter
    // and the meter intent commit together: an item is claimed and counted once,
    // or not at all. An overlapping claim of the same item finds the marker and
    // writes nothing.
    const result = await db().runTransaction(async (tx) => {
      const marker = await tx.get(markerRef);
      if (marker.exists) return { earlier: marker.data(), events: [] as BillingEvent[] };
      const fenceOn = unmarked ? await readMarksFence(tx) : true;
      const reads = refs ? { user: await tx.get(refs.user), usage: await tx.get(refs.usage) } : null;
      tx.set(targetRef, unmarked ? { ...claimedItem, ...newUnmarkedFields(fenceOn, claimedItem.mark) } : claimedItem);
      tx.set(markerRef, { uid: auth.uid, itemId: newId, lang, claimId, sessionNamespace, at: timestamp });
      if (!refs || !reads) return { earlier: null, events: [] as BillingEvent[] };
      const accounted = accountFirstCompletion(tx, {
        auth, itemId: newId, taskId: "claim", lang, client: "console", source: "claim",
        now: new Date(timestamp), refs, reads,
      });
      for (const e of accounted.effects) {
        recordEffect(tx, e.id, { kind: e.kind, sourceId: claimId, uid: auth.uid, itemId: newId, payload: e.payload, now: timestamp });
      }
      return { earlier: null, events: accounted.events };
    });
    if (result.earlier) {
      // Lost the race to an overlapping claim: nothing was written here.
      returnEarlier(result.earlier);
      continue;
    }
    for (const e of result.events) emitEvent(e.ev, e.fields);
    transferred += 1;
    claimedPairs.push({ from: doc.id, to: newId });
    if (plan?.kind === "survey") sessions.push({ id: newId, sourceId: doc.id, disposition: plan.disposition });
    items.push({ id: newId, lang: String(data.lang || ""), created: timestamp });
  }

  // Send the meter events this claim recorded. Best effort: the effects
  // sweeper delivers anything left, and each id is fixed per copy.
  if (counting && transferred > 0) await processEffectsFor(claimId);

  items.sort((a, b) => b.created - a.created);
  logClaimEvent({ outcome: "ok", transferred, session: sessionNamespace, claimId, items: claimedPairs });
  return {
    transferred,
    sessionNamespace,
    items: items.map(({ id, lang }) => ({ id, lang })),
    sessions,
  };
  } catch (err: any) {
    logClaimEvent({ outcome: "error", session: sessionNamespace, claimId, err: String(err?.message ?? err) });
    throw err;
  }
}
