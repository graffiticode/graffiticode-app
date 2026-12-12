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
//
// T2 (graffiticode docs/i4-rollout-plan.md §2): evidence for the api's
// telemetry. Every server-side api request also carries
// `User-Agent: graffiticode-app-<service>/<release>`, with or without
// attestation, so the api can label a request that has no identity with the
// frontend that claims it. And each request that is about to go without an
// identity while attestation is on writes one structured event first:
//   { event: "api-identity", outcome: "no-token", service, route }
// synchronously, before the caller dispatches it, with nothing buffered, so
// the number of events is the number of omissions even if the instance is
// stopped without running any shutdown handling. `route` is a fixed class of
// the api path, never the path or its query. The rate-limited message below
// stays as well, as a readable signal; it doesn't count anything.
import { coreConfig } from "../config.js";
import type { ApiAgentService } from "../config.js";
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

// The api's route classes, as the api's own telemetry (T1) names them.
export type ApiRouteClass = "data" | "compile" | "sign" | "form" | "command" | "task" | "other";

// The class of an api path or URL: its first path segment, matched exactly.
// Never returns any text from the path itself.
export function apiRouteClass(path: string | undefined): ApiRouteClass {
  if (typeof path !== "string" || !path) return "other";
  let pathname = path;
  try {
    pathname = new URL(path, "http://route.invalid").pathname;
  } catch {
    return "other";
  }
  const [first = "", second = ""] = pathname.split("/").filter(Boolean);
  switch (first) {
    case "data": return "data";
    case "compile": return "compile";
    case "form": return "form";
    case "command": return "command";
    case "task": case "tasks": return "task";
    case "preview": return second === "sign" ? "sign" : "other";
    default: return "other";
  }
}

export const USER_AGENT_HEADER = "User-Agent";

// `graffiticode-app-<service>/<release>`: both parts come from config, which
// keeps only known service names and a plain release token.
export function apiUserAgent(): string {
  const { apiIdentity } = coreConfig();
  const service: ApiAgentService = apiIdentity?.service ?? "unknown";
  return `graffiticode-app-${service}/${apiIdentity?.release ?? "unknown"}`;
}

// The event for one request about to go to the api without an identity. A
// plain synchronous write: no buffer, timer or flush to lose it.
const logNoToken = (route: ApiRouteClass) => {
  console.log(JSON.stringify({
    severity: "WARNING",
    event: "api-identity",
    outcome: "no-token",
    service: coreConfig().apiIdentity?.service ?? "unknown",
    route,
  }));
};

// The headers that attest this server to the api: `{ X-Caller-Identity }`, or
// none (above). Never throws. With attestation on and no token, it writes the
// no-token event for `path`'s route class before returning, so before the
// caller sends the request.
export async function apiIdentityHeaders({ path }: { path?: string } = {}): Promise<Record<string, string>> {
  if (typeof window !== "undefined") return {};
  const { apiIdentity } = coreConfig();
  if (!apiIdentity?.enabled) return {};
  const now = Date.now();
  try {
    return { [CALLER_IDENTITY_HEADER]: await tokenFor(apiIdentity.audience, now) };
  } catch (err) {
    logNoToken(apiRouteClass(path));
    // At most once a minute; never the token.
    if (now - lastFailureLogged > 60_000) {
      lastFailureLogged = now;
      console.error("api identity: no token; the request goes without one", (err as Error)?.name ?? "error");
    }
    return {};
  }
}

// `headers` with this server's attestation and User-Agent added (they replace
// any caller-set X-Caller-Identity or User-Agent, whatever its case). `path`
// is the api path or URL the headers are for: one call per request, made just
// before it is sent. In a browser, the headers are returned as given.
export async function withApiIdentity<T extends Record<string, string>>(headers?: T, { path }: { path?: string } = {}): Promise<Record<string, string>> {
  const replaced = typeof window === "undefined"
    ? [CALLER_IDENTITY_HEADER.toLowerCase(), USER_AGENT_HEADER.toLowerCase()]
    : [CALLER_IDENTITY_HEADER.toLowerCase()];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (!replaced.includes(k.toLowerCase())) out[k] = v;
  }
  if (typeof window !== "undefined") return out;
  return { ...out, [USER_AGENT_HEADER]: apiUserAgent(), ...(await apiIdentityHeaders({ path })) };
}

// For tests.
export function resetApiIdentityCache() {
  cached = null;
  inflight = null;
  lastFailureLogged = 0;
}
