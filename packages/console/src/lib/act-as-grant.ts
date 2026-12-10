// POST /api/internal/act-as-grant: the console signs act-as grants for MCP
// and OpenAPI, which reserve generations and record saves in-process but no
// longer hold ACT_AS_GRANT_SECRET (core/src/act-as-grants.ts).
//
// Two credentials, both required:
//   X-Caller-Identity  the calling service's Google ID token for
//                      ACT_AS_GRANT_AUDIENCE, from one of the allowed service
//                      accounts (ACT_AS_GRANT_CALLERS; default mcp-run@ and
//                      openapi-run@). Anything else is 403.
//   Authorization      Bearer <the user's own sign-in token>, verified by the
//                      auth service. The grant's uid is that token's, and
//                      nothing else: a request can't name a uid, so a caller
//                      holding one user's token can't get another's grant. 401
//                      when absent or refused by the auth service; 503 when the
//                      auth service is down, slow or fails (core/src/auth.ts).
//
// The body names one of the two existing flows and only its ids:
//   { flow: "generation", generationId }
//   { flow: "effect", sourceId: "save-<uuid>", kind: "connection_write", taskId }
// Purpose, subject and expiry are built here by core's rules (grantClaims).
// Any other flow or field (a service job, a uid, a purpose, a subject, an
// expiry) is 400. No grant is issued for the free-plan system account, nor an
// effect grant for the eval account, as the producers never sign one.
//
// The answer is { grant } with Cache-Control: no-store. Neither token nor the
// grant is logged.
import { verifyCaller, CallerRefused } from "./item-authority";
import { grantClaims, parseGrantRequest, GrantRequestRefused, type GrantRequest } from "@graffiticode-app/core/act-as-grants";
import type { ActAsGrant } from "@graffiticode-app/core/act-as";
import { UserTokenRejected } from "@graffiticode-app/core/auth";

export const DEFAULT_CALLERS = [
  "mcp-run@graffiticode-app.iam.gserviceaccount.com",
  "openapi-run@graffiticode-app.iam.gserviceaccount.com",
];

export const parseGrantCallers = (value: string | undefined): string[] => {
  const list = (value ?? "").split(",").map(s => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_CALLERS;
};

type IdTokenPayload = { iss?: string; email?: string; email_verified?: boolean; aud?: unknown } | undefined;

export type GrantDeps = {
  audience: string;
  callers: string[];
  verifyIdToken: (args: { idToken: string; audience: string }) => Promise<IdTokenPayload>;
  verifyUserToken: (token: string) => Promise<{ uid: string }>;
  sign: (grant: ActAsGrant) => string;
  // FREE_PLAN_UID: never granted. EVAL_UID: no effect grant (connectionIntent).
  freePlanUid?: string;
  evalUid?: string;
  now?: () => number;
};

export type GrantAnswer = { status: number; body: Record<string, unknown>; refusal?: string };

const refused = (status: number, error: string, refusal: string): GrantAnswer => ({ status, body: { error }, refusal });

export async function actAsGrantAnswer({ callerIdentity, authorization, body }: {
  callerIdentity: string | string[] | undefined;
  authorization: string | string[] | undefined;
  body: unknown;
}, deps: GrantDeps): Promise<GrantAnswer> {
  // The service first: nothing is said about users to anyone else.
  let caller: string;
  try {
    if (typeof callerIdentity !== "string" || !callerIdentity) throw new CallerRefused("no caller identity");
    caller = await verifyCaller({
      authorization: `Bearer ${callerIdentity}`,
      audience: deps.audience,
      callers: deps.callers,
      verifyIdToken: deps.verifyIdToken,
    });
  } catch (e) {
    if (e instanceof CallerRefused) return refused(403, "Forbidden", `caller: ${e.message}`);
    throw e;
  }
  let request: GrantRequest;
  try {
    request = parseGrantRequest(body);
  } catch (e) {
    if (e instanceof GrantRequestRefused) return refused(400, "Bad request", `request: ${e.message}`);
    throw e;
  }
  const match = typeof authorization === "string" ? /^Bearer\s+(\S+)$/.exec(authorization) : null;
  if (!match) return refused(401, "Unauthorized", "no user token");
  let uid: string;
  try {
    ({ uid } = await deps.verifyUserToken(match[1]));
  } catch (e) {
    // 401 only when the auth service definitively refused the token. Its
    // outage, a timeout or any other upstream failure is 503: the token may be
    // good, and no grant is issued either way.
    if (e instanceof UserTokenRejected) return refused(401, "Unauthorized", "user token refused");
    return refused(503, "Unavailable", `user token not verified: ${(e as Error)?.message ?? e}`);
  }
  if (deps.freePlanUid && uid === deps.freePlanUid) return refused(403, "Forbidden", "free-plan account");
  if (request.flow === "effect" && deps.evalUid && uid === deps.evalUid) return refused(403, "Forbidden", "eval account");
  const grant = deps.sign(grantClaims(uid, request, (deps.now ?? Date.now)()));
  void caller;
  return { status: 200, body: { grant } };
}
