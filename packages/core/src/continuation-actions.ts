// The explicit L0182 actions a signed-in user takes (docs/respondent-sessions-proposal.md §4.4):
// continue a free-plan workspace's survey responses to their account (claim,
// continuation-claims.ts), and continue one of their survey responses to another user (transfer,
// continuation-transfers.ts). The console's GraphQL mutations call these; the existing claim
// (claims.ts claimFreePlanSession, which copies ordinary items and refuses a workspace holding a
// survey response) is unchanged.
//
// OFF BY DEFAULT, twice: both need RESPONDENT_SESSIONS=on, and a continuation client, which exists
// only once CONTINUATION_API_AUDIENCE is set (continuation-client.ts). Without either, nothing is
// registered and the result says why.
//
// - The caller's credentials are verified by the console's authentication before these run: the
//   caller's uid and the access token they presented, which is relayed for the api to validate
//   for the same uid (continuation-client.ts). A free-plan session is never the caller.
// - The action id is the frontend's: opaque, stable across retries of one action, never derived
//   from a token. It is scoped to the verified caller (`<uid>:<id>`), so one user's id can never
//   name, or block, another user's action.
// - A claim's workspace comes only from a claim link this console signed (claim-token.ts); the
//   respondent's workspace credential is issued for it here, so the api is told the workspace
//   only when the link proves it.

import { verifyClaimToken } from "./lib/claim-token.js";
import { mintSessionToken } from "./lib/free-plan-session-token.js";
import { respondentSessionsEnabled, taskHead } from "./respondent-session.js";
import type { ContinuationClient } from "./continuation-client.js";
import { claimResponses, type ClaimResult } from "./continuation-claims.js";
import { transferResponse, type TransferResult } from "./continuation-transfers.js";

// The frontend's action id: 16 to 128 characters of [A-Za-z0-9_-] (a UUID qualifies).
export const ACTION_ID = /^[A-Za-z0-9_-]{16,128}$/;
export const scopedActionId = (uid: string, actionId: string) => `${uid}:${actionId}`;

// The signed-in caller, as the console verified them.
export type VerifiedCaller = { uid: string; accessToken: string; freePlan?: boolean };

type Refused = { status: "refused"; reason: string };

// The local gates, checked before any credential is fetched or anything else is read: the flag,
// and a configured continuation client.
export const actionsOff = (client: ContinuationClient | null): Refused | null => {
  if (!respondentSessionsEnabled()) return { status: "refused", reason: "respondent-sessions-off" };
  if (!client) return { status: "refused", reason: "continuations-unavailable" };
  return null;
};

const precheck = (caller: VerifiedCaller, actionId: unknown, client: ContinuationClient | null): Refused | null => {
  const off = actionsOff(client);
  if (off) return off;
  if (!caller || caller.freePlan || typeof caller.uid !== "string" || !caller.uid || typeof caller.accessToken !== "string" || !caller.accessToken) {
    return { status: "refused", reason: "respondent-credential-missing" };
  }
  if (typeof actionId !== "string" || !ACTION_ID.test(actionId)) return { status: "refused", reason: "action-id-invalid" };
  return null;
};

// The caller's id back in place of the scoped one, so a result never shows another form of it.
const withActionId = <T extends { actionId?: string }>(result: T, actionId: string): T =>
  ("actionId" in result ? { ...result, actionId } : result);

// Claim: the workspace's survey responses, continued to the caller.
export async function claimSurveyResponses({ caller, claimToken, actionId, client, freePlanUid, freePlanToken }: {
  caller: VerifiedCaller;
  // The claim link's signed token: the workspace.
  claimToken: string;
  actionId: string;
  client: ContinuationClient | null;
  // The trial account, which holds the workspace's items, and its token to read their tasks.
  freePlanUid: string;
  freePlanToken: string;
}): Promise<ClaimResult> {
  const refused = precheck(caller, actionId, client);
  if (refused) return refused;
  let workspace: { sessionNamespace: string; sessionUuid: string };
  try {
    workspace = await verifyClaimToken(claimToken);
  } catch {
    return { status: "refused", reason: "claim-link-invalid" };
  }
  const workspaceCredential = await mintSessionToken({ sessionNamespace: workspace.sessionNamespace, sessionUuid: workspace.sessionUuid });
  const result = await claimResponses({
    client: client as ContinuationClient,
    actionId: scopedActionId(caller.uid, actionId),
    respondent: { uid: caller.uid, accessToken: caller.accessToken, workspace: workspace.sessionNamespace, workspaceCredential },
    freePlanUid,
    readTask: (taskId) => taskHead(taskId, { uid: freePlanUid, token: freePlanToken }),
  });
  return withActionId(result as any, actionId);
}

// Transfer: one of the caller's survey responses, continued to another user.
export async function transferSurveyResponse({ caller, itemId, recipientUid, actionId, client, freePlanUid }: {
  caller: VerifiedCaller;
  itemId: string;
  recipientUid: string;
  actionId: string;
  client: ContinuationClient | null;
  freePlanUid: string;
}): Promise<TransferResult> {
  const refused = precheck(caller, actionId, client);
  if (refused) return refused;
  const result = await transferResponse({
    client: client as ContinuationClient,
    actionId: scopedActionId(caller.uid, actionId),
    sender: { uid: caller.uid, accessToken: caller.accessToken },
    itemId,
    recipientUid,
    freePlanUid,
    readTask: (taskId) => taskHead(taskId, { uid: caller.uid, token: caller.accessToken }),
  });
  return withActionId(result as any, actionId);
}
