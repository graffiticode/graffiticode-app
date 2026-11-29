// Free-plan workspace attestation (docs/respondent-sessions-proposal.md §4.3; the graffiticode
// api's decision 3): a frontend may state a free-plan caller's workspace to the backend, as an
// attested field on its own service-authenticated call, only when the caller presented a
// signed workspace credential this console issued (free-plan-session-token.ts) that covers
// that workspace.
//
// The legacy raw session uuid is NOT proof: it is self-asserted (anyone can send one), so its
// hashed namespace is never attested, whatever FREE_PLAN_REQUIRE_SIGNED_SESSION says. Nor is a
// workspace adopted from an item (workspace-adoption.ts): adoption decides where a mutation
// lands, not who the caller is.
//
// A helper only: no outbound call attests anything yet.

import { looksLikeSessionToken, verifySessionToken } from "./free-plan-session-token.js";

// The workspace the credential attests, or null. With `workspace`, only that one: a credential
// for another workspace attests nothing.
export async function attestedWorkspace(credential: unknown, workspace?: string | null): Promise<string | null> {
  if (typeof credential !== "string" || !looksLikeSessionToken(credential)) return null;
  let sessionNamespace: string;
  try {
    ({ sessionNamespace } = await verifySessionToken(credential));
  } catch {
    return null;
  }
  if (workspace !== undefined && workspace !== null && workspace !== sessionNamespace) return null;
  return sessionNamespace;
}
