// A calling service's verified identity from `X-Caller-Identity`: a Google ID token for the
// route's own audience, from a service account on the route's allowlist. Each route
// configures both separately; a right audience from an unlisted caller, or a listed caller
// with another audience, is refused.
//
// Used by the respondent-authority route (respondent-authority.ts). The item-authority route
// keeps its own Authorization-header check (item-authority.ts), unchanged.

export const CALLER_IDENTITY_HEADER = "x-caller-identity";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export class ServiceCallerRefused extends Error {}
// Google's certificates couldn't be reached: not the caller's fault, and a retry may succeed.
export class ServiceIdentityUnavailable extends Error {}

const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);
export const verifierUnavailable = (err: any): boolean => {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (NETWORK_CODES.has(String(e.code))) return true;
    const status = e.response?.status ?? e.status;
    if (typeof status === "number" && status >= 500) return true;
    if (/fetch failed|socket hang up/i.test(String(e.message ?? ""))) return true;
  }
  return false;
};

export const parseList = (value: string | undefined): string[] =>
  (value ?? "").split(",").map(s => s.trim()).filter(Boolean);

// The verified caller's email, ServiceCallerRefused, or ServiceIdentityUnavailable.
export const verifyServiceIdentity = async ({ header, audience, callers, verifyIdToken }: {
  header: string | string[] | undefined;
  audience: string;
  callers: string[];
  verifyIdToken: (args: { idToken: string; audience: string }) => Promise<{ iss?: string; email?: string; email_verified?: boolean; aud?: unknown } | undefined>;
}): Promise<string> => {
  const idToken = Array.isArray(header) ? header[0] : header;
  if (typeof idToken !== "string" || !idToken) throw new ServiceCallerRefused("no caller identity");
  let payload;
  try {
    payload = await verifyIdToken({ idToken, audience });
  } catch (err) {
    if (verifierUnavailable(err)) throw new ServiceIdentityUnavailable("caller identity could not be verified");
    throw new ServiceCallerRefused("token did not verify");
  }
  if (!payload || !GOOGLE_ISSUERS.has(payload.iss ?? "") || payload.email_verified !== true || payload.aud !== audience) {
    throw new ServiceCallerRefused("not a verified Google service account token for this route");
  }
  if (typeof payload.email !== "string" || !callers.includes(payload.email)) throw new ServiceCallerRefused("caller not allowed");
  return payload.email;
};
