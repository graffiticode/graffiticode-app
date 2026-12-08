// I4 (backend docs/installation-boundary-plan.md, I-2): this server's attestation
// to the api. Every server-side request to the api carries `X-Caller-Identity`,
// a Google ID token for this service's own account with audience
// `urn:graffiticode:api`. The api verifies it against its pinned installation
// registry (callers.api), and the verified account names the installation.
//
//   enabled, token obtained   the header
//   enabled, no token         no header, logged: the api reads an absent
//                             identity as Graffiticode only while it runs
//                             lenient (INSTALLATION_IDENTITY_LENIENT=1), and
//                             strict (I6) it refuses every protected path.
//                             Never a weaker identity than the one it lacks.
//   disabled, or a browser    no header (a browser has no service identity)
//
// Enabled by GC_API_ATTESTATION=on (config.ts apiIdentity). Turn it on only
// once the api's pinned registry lists this server's account: an identity the
// api can't verify (an unregistered account included) is refused with 401 on
// every route, public reads included, and never read as anonymous.
//
// The token goes only to the api: callers add these headers to requests for
// coreConfig().apiUrl, never anywhere else. Browser-safe: lib/api.ts imports it.
import { coreConfig } from "../config.js";
import { identityToken } from "../identity-token.js";

export const CALLER_IDENTITY_HEADER = "X-Caller-Identity";

// Google ID tokens last an hour; refetch well before that.
const TOKEN_TTL_MS = 10 * 60 * 1000;

let cached: { audience: string; token: string; expires: number } | null = null;
let inflight: { audience: string; promise: Promise<string> } | null = null;
let lastFailureLogged = 0;

const tokenFor = async (audience: string, now: number): Promise<string> => {
  if (cached && cached.audience === audience && now < cached.expires) return cached.token;
  if (inflight && inflight.audience === audience) return inflight.promise;
  const promise = identityToken(audience).then(token => {
    if (typeof token !== "string" || !token) throw new Error("empty identity token");
    cached = { audience, token, expires: Date.now() + TOKEN_TTL_MS };
    return token;
  });
  inflight = { audience, promise };
  try {
    return await promise;
  } finally {
    if (inflight?.promise === promise) inflight = null;
  }
};

// The headers that attest this server to the api: `{ X-Caller-Identity }`, or
// none (above). Never throws.
export async function apiIdentityHeaders(): Promise<Record<string, string>> {
  if (typeof window !== "undefined") return {};
  const { apiIdentity } = coreConfig();
  if (!apiIdentity?.enabled) return {};
  const now = Date.now();
  try {
    return { [CALLER_IDENTITY_HEADER]: await tokenFor(apiIdentity.audience, now) };
  } catch (err) {
    // At most once a minute; never the token.
    if (now - lastFailureLogged > 60_000) {
      lastFailureLogged = now;
      console.error("api identity: no token; the request goes without one", (err as Error)?.name ?? "error");
    }
    return {};
  }
}

// `headers` with this server's attestation added (it replaces any caller-set
// X-Caller-Identity, whatever its case).
export async function withApiIdentity<T extends Record<string, string>>(headers?: T): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() !== CALLER_IDENTITY_HEADER.toLowerCase()) out[k] = v;
  }
  return { ...out, ...(await apiIdentityHeaders()) };
}

// For tests.
export function resetApiIdentityCache() {
  cached = null;
  inflight = null;
  lastFailureLogged = 0;
}
