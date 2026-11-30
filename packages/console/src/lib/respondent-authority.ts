// Respondent authority for an UNBOUND session, for the graffiticode api's C4 submission check
// (graffiticode repo: packages/api/src/respondent.js buildRespondentAuthority,
// docs/c4-runtime-lifecycle.md §1.3 and §6; docs/respondent-sessions-proposal.md §4.3).
//
//   POST /api/internal/respondent-authority { session }
//     { bound: false, principal }   the item whose id is the session, held by one principal
//     { unknown: true }             no such item, or one whose holder can't be stated
//     { ambiguous: true }           the id is held under more than one owner
//
// Exactly those top-level shapes, nothing more. Bindings live only in the api's store (protocol
// (c)): the api asks here only for sessions it holds no binding for, and this console never
// mirrors one or answers `bound: true`. A principal is full, as the api compares it:
//   { kind: "user", uid, installation: "graffiticode" }
//   { kind: "freePlan", uid, workspace, installation: "graffiticode" }
// The shared trial uid is never a user principal, and a free-plan item without a valid
// workspace is unknown, never downgraded.
//
// Authority is retained through archive (`mark: 5`) and free-plan expiry: neither filter
// applies here (lifecycle §6). A session is any non-empty string, as L0182 accepts one (not
// C5's item-id pattern); one that can't be an item id answers unknown. A lookup that fails is
// temporary (503), never unknown.
//
// Off by default: without RESPONDENT_AUTHORITY_AUDIENCE, RESPONDENT_AUTHORITY_CALLERS and
// FREE_PLAN_UID the route doesn't answer (404). The trial uid is required because a legacy
// shared-account item may lack `freePlan: true`: without it such an item would read as a user.

import { DEFAULT_AUDIENCE as ITEM_AUTHORITY_DEFAULT_AUDIENCE } from "./item-authority";
import { parseList } from "./service-identity";

export const RESPONDENT_AUTHORITY_PATH = "/api/internal/respondent-authority";
export const INSTALLATION = "graffiticode";
// Firestore's limit on a document id: a longer session can't name an item.
const MAX_ITEM_ID_BYTES = 1500;

export type RespondentConfig = { audience: string; callers: string[]; freePlanUid: string } | { error: string } | null;

// Both settings, separately; the audience never the item-authority route's, so a token for one
// route is never accepted by the other.
export const parseRespondentAuthorityConfig = (env: Record<string, string | undefined> = process.env): RespondentConfig => {
  const audience = env.RESPONDENT_AUTHORITY_AUDIENCE || null;
  const callers = parseList(env.RESPONDENT_AUTHORITY_CALLERS);
  if (!audience && callers.length === 0) return null;
  if (!audience || callers.length === 0) return { error: "RESPONDENT_AUTHORITY_AUDIENCE and RESPONDENT_AUTHORITY_CALLERS are both required" };
  if (audience === (env.ITEM_AUTHORITY_AUDIENCE || ITEM_AUTHORITY_DEFAULT_AUDIENCE)) {
    return { error: "RESPONDENT_AUTHORITY_AUDIENCE must differ from the item-authority audience" };
  }
  const freePlanUid = env.FREE_PLAN_UID || null;
  if (!freePlanUid) return { error: "FREE_PLAN_UID is required to classify the shared trial account" };
  return { audience, callers, freePlanUid };
};

export type Principal =
  | { kind: "user"; uid: string; installation: string }
  | { kind: "freePlan"; uid: string; workspace: string; installation: string };
export type RespondentAnswer = { bound: false; principal: Principal } | { unknown: true } | { ambiguous: true };

// What the console's store holds for an item id: `consistent` is whether the doc's own id
// agrees with its `id` field.
export type RespondentRecord = {
  ownerUid: string | null;
  freePlan: boolean;
  sessionNamespace: unknown;
  respondentSession: unknown;
  consistent: boolean;
};

export const validSession = (session: unknown): session is string => typeof session === "string" && session.length > 0;

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export const respondentAuthorityAnswer = async ({ session, findItems, freePlanUid }: {
  session: string;
  findItems: (itemId: string) => Promise<RespondentRecord[]>;
  // The shared trial account's uid (FREE_PLAN_UID). Required: without it the shared account
  // can't be told from a user.
  freePlanUid: string;
}): Promise<RespondentAnswer> => {
  if (!nonEmpty(freePlanUid)) throw new Error("respondent authority needs the shared trial uid");
  if (Buffer.byteLength(session, "utf8") > MAX_ITEM_ID_BYTES) return { unknown: true };
  const found = await findItems(session);
  if (found.length === 0) return { unknown: true };
  if (found.length > 1 || found.some(r => !r.consistent)) return { ambiguous: true };
  const [item] = found;
  if (!nonEmpty(item.ownerUid)) return { unknown: true };
  // An item that continues another session doesn't hold its own id as a session.
  if (item.respondentSession !== undefined && item.respondentSession !== null && item.respondentSession !== session) return { unknown: true };
  const trial = item.freePlan || item.ownerUid === freePlanUid;
  if (trial) {
    // A shared-account item without its free-plan mark and workspace, or a mark under another
    // account: unknown, never a user.
    if (!item.freePlan || !nonEmpty(item.sessionNamespace)) return { unknown: true };
    if (item.ownerUid !== freePlanUid) return { unknown: true };
    return { bound: false, principal: { kind: "freePlan", uid: item.ownerUid, workspace: item.sessionNamespace, installation: INSTALLATION } };
  }
  return { bound: false, principal: { kind: "user", uid: item.ownerUid, installation: INSTALLATION } };
};

// The console's store: the items whose `id` is the session, under any owner, at most two.
// No archive or expiry filter: those are visibility, not authority.
export const firestoreRespondentRecords = (db: any) => async (itemId: string): Promise<RespondentRecord[]> => {
  const snap = await db.collectionGroup("items").where("id", "==", itemId).limit(2).get();
  return snap.docs.map((d: any) => {
    const data = d.data() ?? {};
    return {
      ownerUid: d.ref.parent?.parent?.id ?? null,
      freePlan: data.freePlan === true,
      sessionNamespace: data.sessionNamespace,
      respondentSession: data.respondentSession,
      consistent: d.id === itemId,
    };
  });
};
