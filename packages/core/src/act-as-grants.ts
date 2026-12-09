// Who signs act-as grants (act-as.ts). The console holds ACT_AS_GRANT_SECRET
// and signs; MCP and OpenAPI, which reserve generations and record saves
// in-process, ask the console for each grant instead of holding the secret
// (graffiticode-app: "console signs the grants", owner decision 2026-12-09).
//
//   ACT_AS_GRANT_SIGNER  local    sign here with ACT_AS_GRANT_SECRET (the console; the default)
//                        console  ask the console's POST /api/internal/act-as-grant
//   ACT_AS_GRANT_URL     the console route (default: the installation's console + ACT_AS_GRANT_PATH)
//
// The console derives the grant's uid from the user's own sign-in token and
// builds its subject and expiry with the rules below, so a caller can name
// only the flow and its ids. Only the two existing flows exist: a generation
// (reserveGeneration) and a save's connection-write effect (items.ts). There
// is no fallback: a producer in console mode that can't get a grant fails
// before anything is written, as a producer without the secret always has.
import { coreConfig } from "./config.js";
import { identityToken } from "./identity-token.js";
import { signGrant, type ActAsGrant } from "./act-as.js";

// The generation grant outlives the job's deadline (JOB_DEADLINE_MS) by a margin.
export const GENERATION_GRANT_MS = 60 * 60_000;
// An effect grant lasts the effect's whole retry window (a week-long outage).
export const EFFECT_GRANT_MS = 7 * 24 * 60 * 60_000;
// The only effect a grant is issued for.
export const CONNECTION_WRITE = "connection_write";

export type GrantRequest =
  | { flow: "generation"; generationId: string }
  | { flow: "effect"; sourceId: string; kind: typeof CONNECTION_WRITE; taskId: string };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// randomUUID(): a generation's id.
export const GENERATION_ID_RE = new RegExp(`^${UUID}$`);
// `save-${randomUUID()}`: a save's source id (items.ts). A generation's own
// connection write is recorded by the worker, which runs in the console.
export const SAVE_SOURCE_RE = new RegExp(`^save-${UUID}$`);
// A task id or pipeline (id+id...): no ":" so the subject stays unambiguous.
export const TASK_ID_RE = /^[A-Za-z0-9_+=.-]{1,2048}$/;

export class GrantRequestRefused extends Error {}

// A request as the console accepts it: exactly one flow's fields, nothing
// else. In particular no uid, purpose, subject or expiry: those are the
// console's.
export function parseGrantRequest(body: unknown): GrantRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new GrantRequestRefused("body must be an object");
  const b = body as Record<string, unknown>;
  const keys = Object.keys(b).sort().join(",");
  if (b.flow === "generation") {
    if (keys !== "flow,generationId") throw new GrantRequestRefused("generation takes only generationId");
    if (typeof b.generationId !== "string" || !GENERATION_ID_RE.test(b.generationId)) throw new GrantRequestRefused("bad generationId");
    return { flow: "generation", generationId: b.generationId };
  }
  if (b.flow === "effect") {
    if (keys !== "flow,kind,sourceId,taskId") throw new GrantRequestRefused("effect takes only sourceId, kind and taskId");
    if (b.kind !== CONNECTION_WRITE) throw new GrantRequestRefused("unknown effect kind");
    if (typeof b.sourceId !== "string" || !SAVE_SOURCE_RE.test(b.sourceId)) throw new GrantRequestRefused("bad sourceId");
    if (typeof b.taskId !== "string" || !TASK_ID_RE.test(b.taskId)) throw new GrantRequestRefused("bad taskId");
    return { flow: "effect", sourceId: b.sourceId, kind: CONNECTION_WRITE, taskId: b.taskId };
  }
  throw new GrantRequestRefused("unknown flow");
}

// The grant's claims: the existing generation and effect rules.
export function grantClaims(uid: string, request: GrantRequest, now: number): ActAsGrant {
  return request.flow === "generation"
    ? { purpose: "generation", uid, subject: request.generationId, notAfter: now + GENERATION_GRANT_MS }
    : { purpose: "effect", uid, subject: `${request.sourceId}:${request.kind}:${request.taskId}`, notAfter: now + EFFECT_GRANT_MS };
}

// The console couldn't give a grant: the producer's work fails, retryably.
export class GrantUnavailable extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "GrantUnavailable";
  }
}

const decodeClaims = (grant: string) => {
  try {
    return JSON.parse(Buffer.from(grant.split(".")[0], "base64url").toString("utf8"));
  } catch {
    return null;
  }
};

// The grant for `request`, acting for `principal` (the request's verified
// user and the token it came with). Local mode signs; console mode asks the
// console with this service's identity and the user's token, and accepts
// only a grant for this user, purpose and subject.
export async function grantFor(principal: { uid: string; token: string }, request: GrantRequest, now = Date.now()): Promise<string> {
  const { actAs } = coreConfig();
  if (actAs.signer === "local") return signGrant(grantClaims(principal.uid, request, now));
  if (actAs.signer !== "console") throw new GrantUnavailable(`ACT_AS_GRANT_SIGNER must be local or console`);
  if (!actAs.grantUrl) throw new GrantUnavailable("ACT_AS_GRANT_URL is not set");
  if (!principal.token) throw new GrantUnavailable("act-as grant: no user token to present");
  let identity: string;
  try {
    identity = await identityToken(actAs.grantAudience);
  } catch (err) {
    throw new GrantUnavailable(`act-as grant: caller identity: ${(err as Error)?.message ?? err}`);
  }
  let res: Response;
  try {
    res = await fetch(actAs.grantUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${principal.token}`, "X-Caller-Identity": identity },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new GrantUnavailable(`act-as grant: ${(err as Error)?.message ?? err}`);
  }
  const body: any = await res.json().catch(() => null);
  if (!res.ok) throw new GrantUnavailable(`act-as grant refused: ${res.status}`);
  const grant = body?.grant;
  const want = grantClaims(principal.uid, request, 0);
  const got = typeof grant === "string" ? decodeClaims(grant) : null;
  if (!got || got.p !== want.purpose || got.u !== principal.uid || got.s !== want.subject || !Number.isFinite(got.n)) {
    throw new GrantUnavailable("act-as grant: the console's grant is not for this request");
  }
  return grant;
}
