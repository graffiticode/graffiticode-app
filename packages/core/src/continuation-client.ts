// The console's client for the graffiticode api's internal continuation routes
// (packages/api/src/routes/continuations.js at 2d80020b): C0 register, C2 prepare, C3a
// ack-finalized, C4 activate, cancel, the settled acknowledgement, and status.
//
// Inactive by default: without CONTINUATION_API_AUDIENCE there is no client
// (parseContinuationClientConfig returns null), and nothing calls the api. The audience has no
// default and is never the caller-context audience, as the api requires.
//
// Every call carries THIS service's identity, X-Caller-Identity: a Google ID token for the
// audience, from the runtime's metadata server (act-as.ts identityToken). It is server-owned:
// no caller can supply or replace it. C0 also carries the RESPONDENT's credentials, as the
// merged contract defines them:
//   Authorization: Bearer <the respondent's Graffiticode access token>, which the api validates;
//   X-Attested-Workspace: a free-plan workspace, only when the respondent presented a signed
//     workspace credential this console issued that covers it (workspace-attestation.ts). A
//     raw session uuid or an adopted workspace is never attested.
// and the action proof in the body: { kind: "claim", claimId } or { kind: "transfer" } with a
// `recipient` principal. Service identity alone authorizes nothing: the api builds both
// principals from these.
//
// Fails closed: anything other than a well-formed success is a ContinuationCallError, temporary
// when the api says so or when it couldn't be reached or understood (network, timeout, a body
// that isn't the routes' envelope, routes not mounted), permanent otherwise. A success whose
// operation isn't the one asked about (another opId or namespace) is refused too.

import { identityToken as metadataIdentityToken } from "./act-as.js";
import { attestedWorkspace } from "./lib/workspace-attestation.js";
import { coreConfig } from "./config.js";
import type { OperationView, Principal } from "./continuation-console.js";

export const ROUTE_PREFIX = "/internal/continuations";
const CALLER_CONTEXT_DEFAULT_AUDIENCE = "urn:graffiticode:api";
const DEFAULT_TIMEOUT_MS = 15_000;

export type ContinuationClientConfig = { audience: string; apiUrl: string };

// CONTINUATION_API_AUDIENCE (required to be active, no default), and the api's base url:
// CONTINUATION_API_URL, else the console's api url.
export const parseContinuationClientConfig = (env: Record<string, string | undefined> = process.env, apiUrl?: string): ContinuationClientConfig | { error: string } | null => {
  const audience = env.CONTINUATION_API_AUDIENCE || null;
  if (!audience) return null;
  if (audience === (env.CALLER_CONTEXT_AUDIENCE || CALLER_CONTEXT_DEFAULT_AUDIENCE)) {
    return { error: "CONTINUATION_API_AUDIENCE must differ from the caller-context audience" };
  }
  const url = env.CONTINUATION_API_URL || apiUrl || null;
  if (!url) return { error: "no api url for the continuation routes" };
  return { audience, apiUrl: url.replace(/\/+$/, "") };
};

export class ContinuationCallError extends Error {
  readonly reason: string;
  readonly temporary: boolean;
  readonly status: number | null;
  constructor(reason: string, { temporary = false, status = null, message }: { temporary?: boolean; status?: number | null; message?: string } = {}) {
    super(message ? `${reason}: ${message}` : reason);
    this.name = "ContinuationCallError";
    this.reason = reason;
    this.temporary = temporary;
    this.status = status;
  }
}

export type Proof = { kind: "claim"; claimId: string } | { kind: "transfer" };

export type RegisterRequest = {
  opId: string;
  session: string;
  source: string;
  sourceVersion: number;
  expectedRevision: number;
  proof: Proof;
  // A transfer's destination, named by the verified holder.
  recipient?: Principal;
};

export type Respondent = {
  // The respondent's Graffiticode access token, relayed for the api to validate.
  accessToken: string;
  // A free-plan respondent's signed workspace credential and the workspace it must cover.
  workspaceCredential?: string | null;
  workspace?: string | null;
};

export type Settlement = { opId: string; settled: boolean; createdAt: number; outcome?: string; at?: number };

export type ContinuationClient = ReturnType<typeof buildContinuationClient>;

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export function buildContinuationClient({
  audience,
  apiUrl,
  identityToken = metadataIdentityToken,
  fetch: fetchImpl = globalThis.fetch as unknown as FetchLike,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
  audience: string;
  apiUrl: string;
  identityToken?: (audience: string) => Promise<string>;
  fetch?: FetchLike;
  timeoutMs?: number;
}) {
  if (!audience || !apiUrl) throw new Error("the continuation client needs an audience and an api url");
  const base = apiUrl.replace(/\/+$/, "");

  const call = async (route: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<any> => {
    let identity: string;
    try {
      identity = await identityToken(audience);
    } catch (err: any) {
      throw new ContinuationCallError("continuation-identity-unavailable", { temporary: true, message: String(err?.message ?? err) });
    }
    if (typeof identity !== "string" || !identity) throw new ContinuationCallError("continuation-identity-unavailable", { temporary: true });
    let status: number;
    let text: string;
    try {
      const res = await fetchImpl(`${base}${ROUTE_PREFIX}/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Caller-Identity": identity, ...extraHeaders },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      text = await res.text();
    } catch (err: any) {
      throw new ContinuationCallError("continuation-unavailable", { temporary: true, message: String(err?.message ?? err) });
    }
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ContinuationCallError("continuation-unavailable", { temporary: true, status, message: `unreadable answer (${status})` });
    }
    if (status === 200 && parsed?.status === "success" && parsed.data && typeof parsed.data === "object") return parsed.data;
    const error = parsed?.error;
    if (status !== 200 && parsed?.status === "error" && typeof error?.reason === "string" && error.reason) {
      throw new ContinuationCallError(error.reason, { temporary: error.temporary === true || status >= 500, status, message: typeof error.message === "string" ? error.message : undefined });
    }
    throw new ContinuationCallError("continuation-unavailable", { temporary: true, status, message: `unexpected answer (${status})` });
  };

  // The answer must be about the operation asked for, in the namespace it was asked in.
  const operation = (data: any, opId: string, namespace?: string): OperationView => {
    if (data?.opId !== opId || typeof data.namespace !== "string" || (namespace !== undefined && data.namespace !== namespace)) {
      throw new ContinuationCallError("continuation-response-invalid", { message: "the answer names another operation" });
    }
    return data as OperationView;
  };

  return {
    // C0. The respondent's credentials and the action proof; never this service's say-so.
    async register(request: RegisterRequest, respondent: Respondent): Promise<OperationView & { replay: boolean }> {
      if (typeof respondent?.accessToken !== "string" || !respondent.accessToken) {
        throw new ContinuationCallError("respondent-credential-missing");
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${respondent.accessToken}` };
      if (respondent.workspace !== undefined && respondent.workspace !== null) {
        const workspace = await attestedWorkspace(respondent.workspaceCredential, respondent.workspace);
        if (!workspace) throw new ContinuationCallError("workspace-unattested");
        headers["X-Attested-Workspace"] = workspace;
      }
      const body: Record<string, unknown> = {
        opId: request.opId,
        session: request.session,
        source: request.source,
        sourceVersion: request.sourceVersion,
        expectedRevision: request.expectedRevision,
        proof: request.proof,
      };
      if (request.recipient !== undefined) body.recipient = request.recipient;
      const view = operation(await call("register", body, headers), request.opId);
      // The registration must be of this request (a replay answers from the recorded one).
      if (view.session !== request.session || view.source !== request.source || view.expectedRevision !== request.expectedRevision) {
        throw new ContinuationCallError("continuation-response-invalid", { message: "the registration differs from the request" });
      }
      return view as OperationView & { replay: boolean };
    },
    prepare: async ({ opId, namespace }: { opId: string; namespace: string }) =>
      operation(await call("prepare", { opId, namespace }), opId, namespace),
    ackFinalized: async ({ opId, namespace, revision, destination, source }: { opId: string; namespace: string; revision: number; destination: string; source: string }) =>
      operation(await call("ack-finalized", { opId, namespace, revision, destination, source }), opId, namespace),
    activate: async ({ opId, namespace }: { opId: string; namespace: string }) =>
      operation(await call("activate", { opId, namespace }), opId, namespace),
    // The console may cancel any operation before C4; a recovery runner's guarded cancel is
    // not this client's.
    cancel: async ({ opId, namespace, reason }: { opId: string; namespace: string; reason: string }) =>
      operation(await call("cancel", { opId, namespace, reason }), opId, namespace),
    async ackSettled({ opId, namespace, outcome }: { opId: string; namespace: string; outcome: "completed" | "cancelled" }): Promise<Settlement> {
      const data = await call("ack-settled", { opId, namespace, outcome });
      if (data?.opId !== opId || data.settled !== true || data.outcome !== outcome) {
        throw new ContinuationCallError("continuation-response-invalid", { message: "the settlement isn't this operation's" });
      }
      return data;
    },
    // The one namespace-discovery read: the operation and its settlement, in the namespace the
    // api's index records.
    async status({ opId }: { opId: string }): Promise<{ operation: OperationView; settlement: Settlement | null }> {
      const data = await call("status", { opId });
      return { operation: operation(data?.operation, opId), settlement: data?.settlement ?? null };
    },
  };
}

// The client from the environment, or null while unconfigured (the default).
export const continuationClientFromEnv = (env: Record<string, string | undefined> = process.env) => {
  const config = parseContinuationClientConfig(env, coreConfig().apiUrl);
  if (!config) return null;
  if ("error" in config) throw new Error(config.error);
  return buildContinuationClient(config);
};
