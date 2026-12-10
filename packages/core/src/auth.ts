// Moved from pages/api/index.ts and pages/api/generate-job.ts (Phase 1: untangle
// inside the console). How a request's credentials become a Principal.
import { createClient } from "@graffiticode/auth/client";
import { coreConfig } from "./config.js";
import { getCredentialsForApiKey } from "./lib/api-credentials.js";
import { buildFreePlanDisabledError, freePlanEnabled, getFreePlanCredentials, isFreePlanRequest } from "./lib/free-plan-context.js";
import { checkBurstLimit, BURST } from "./lib/free-plan-throttle.js";

// The auth service client, created on first use from the configured URL (and
// again if it changes), so importing core has no side effect.
let authClient: { url: string; client: ReturnType<typeof createClient> } | null = null;
function client() {
  const url = coreConfig().authUrl;
  if (!authClient || authClient.url !== url) authClient = { url, client: createClient(url) };
  return authClient.client;
}

// Normalizes any inbound credential into { uid, idToken }, where idToken is
// always a Firebase ID token (or signed JWT) suitable for forwarding to
// api.graffiticode.org. Inbound can be either a Firebase ID token or a raw
// Graffiticode api key — the api-key path exchanges via the auth service.
export async function authenticate(token: string): Promise<{ uid: string; idToken: string }> {
  try {
    const { uid } = await client().verifyToken(token);
    return { uid, idToken: token };
  } catch {
    const { uid, idToken } = await getCredentialsForApiKey(token);
    return { uid, idToken };
  }
}

// A user's own sign-in token (a Firebase ID token or the auth service's JWT),
// verified by the auth service; never an api key. For routes that act only on
// the token's own user (the console's act-as grant route).
//
// Two kinds of failure, kept apart so a caller can answer each correctly:
//   UserTokenRejected     the auth service answered and refused the token (its
//                         400 or 401, which the auth client turns into an error
//                         with that numeric code): definitively invalid. Also a
//                         token that verifies but is delegated: its verified
//                         claims carry `act` (the auth service's act-as tokens,
//                         graffiticode auth routes/internal.js), so it is a
//                         service acting for the user, not the user's own
//                         sign-in. A grant is never issued on one.
//   UserTokenUnavailable  anything else: no answer within the timeout, a
//                         network error, any other status (5xx), an unreadable
//                         body, or a success without a uid or without its
//                         verified claims (which the delegation check needs).
//                         The token may be good; it wasn't verified.
// Neither yields a uid.
export class UserTokenRejected extends Error {}
export class UserTokenUnavailable extends Error {}

export const USER_TOKEN_TIMEOUT_MS = 10_000;

const definitiveRefusal = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 400 || code === 401;
};

export async function verifyUserToken(token: string, { timeoutMs = USER_TOKEN_TIMEOUT_MS, verify = (t: string) => client().verifyToken(t) }: {
  timeoutMs?: number;
  verify?: (token: string) => Promise<{ uid?: unknown; token?: unknown }>;
} = {}): Promise<{ uid: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UserTokenUnavailable(`auth service did not answer within ${timeoutMs}ms`)), timeoutMs);
  });
  let answer: { uid?: unknown; token?: unknown };
  try {
    answer = await Promise.race([verify(token), timeout]);
  } catch (err) {
    if (err instanceof UserTokenUnavailable) throw err;
    if (definitiveRefusal(err)) throw new UserTokenRejected("auth service refused the token");
    throw new UserTokenUnavailable(`auth service: ${(err as Error)?.message ?? err}`);
  } finally {
    clearTimeout(timer);
  }
  const uid = answer?.uid;
  if (typeof uid !== "string" || !uid) throw new UserTokenUnavailable("auth service answered without a uid");
  // The verified claims, as the auth service decoded them (a Firebase ID
  // token's or its own JWT's, custom claims at the top level). Without them
  // delegation can't be ruled out, so nothing is granted.
  const claims = answer.token;
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
    throw new UserTokenUnavailable("auth service answered without the token's claims");
  }
  if (Object.prototype.hasOwnProperty.call(claims, "act")) throw new UserTokenRejected("delegated credential (act)");
  return { uid };
}

export type Principal = {
  uid: string;
  token: string;
  freePlan?: boolean;
  sessionNamespace?: string;
  sessionUuid?: string;
};

export type RequestCredentials = {
  token?: string;
  freePlan?: boolean;
  sessionNamespace?: string;
  sessionUuid?: string;
};

export async function resolveAuth(ctx: RequestCredentials): Promise<Principal> {
  if (ctx.freePlan && !freePlanEnabled()) throw buildFreePlanDisabledError();
  if (ctx.freePlan) {
    const { uid, idToken } = await getFreePlanCredentials();
    // A fresh object per request — resolvers may rebind sessionNamespace onto it
    // (adoptWorkspace) and that must not leak across requests.
    return {
      uid,
      token: idToken,
      freePlan: true,
      sessionNamespace: ctx.sessionNamespace,
      sessionUuid: ctx.sessionUuid,
    };
  }
  const { uid, idToken } = await authenticate(ctx.token);
  return { uid, token: idToken };
}

// The free-plan half of admitting a request: verifies its X-Free-Plan-Session
// and applies the burst guard to every free-plan surface, once, rather than
// resolver by resolver — reads, writes and anything added later are covered
// without having to remember to. Generously sized (see BURST.API); the actual
// budget is items, enforced at creation. Throws an error carrying `status` and
// `payload` for a rejected session (bad signature, expired, or raw uuid once
// signed sessions are required) or a rate-limit rejection.
export async function admitRequest(req: { headers: Record<string, unknown> }) {
  const freePlan = await isFreePlanRequest(req as any);
  // An installation without a free plan refuses anonymous requests outright.
  if (freePlan.freePlan && !freePlanEnabled()) throw buildFreePlanDisabledError();
  if (freePlan.freePlan) {
    await checkBurstLimit(freePlan.sessionNamespace, BURST.API);
  }
  return freePlan;
}
