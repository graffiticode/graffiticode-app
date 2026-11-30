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
// Fails closed: anything other than a well-formed success is a ContinuationCallError. It is
// permanent only when the api itself refused permanently (an error envelope with its reason,
// `status` set). Everything this side can't trust is temporary, so a caller retries or reads
// the operation's status, and never treats it as the api's refusal: the api unreachable or not
// understood (network, timeout, a body that isn't the routes' envelope, routes not mounted),
// and a success that isn't a whole operation, or isn't the one asked about
// (`continuation-response-invalid`). The step it answered may well have committed.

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

const STATES = ["registered", "prepared", "completed", "cancelled"];
const NAMESPACES = ["production", "canary"];
const text = (v: unknown) => typeof v === "string" && v.length > 0;
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const record = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);

// What's wrong with an answer as an operation (routes/continuations.js `view`), or null. Every
// field, and the ones each phase implies: the finalized acknowledgement and the result name this
// operation's revision, destination and source; a completed operation has both; only it has a
// result; a registered one has no acknowledgement yet.
export const operationProblem = (op: any): string | null => {
  if (!record(op)) return "not an operation";
  if (!text(op.opId)) return "opId";
  if (!NAMESPACES.includes(op.namespace)) return "namespace";
  if (!STATES.includes(op.state)) return "state";
  if (!text(op.session) || !text(op.source) || !text(op.destination)) return "session, source or destination";
  if (!count(op.expectedRevision) || op.revision !== op.expectedRevision + 1) return "revision";
  if (!record(op.ack)) return "ack";
  const finalized = op.ack.finalized;
  if (finalized !== undefined) {
    if (!record(finalized) || finalized.revision !== op.revision || finalized.destination !== op.destination || finalized.source !== op.source) return "ack.finalized";
    if (op.state === "registered") return "ack.finalized before prepare";
  }
  if (op.state === "completed") {
    if (finalized === undefined) return "completed without ack.finalized";
    if (!record(op.result) || op.result.revision !== op.revision || op.result.destination !== op.destination) return "result";
  } else if (op.result !== null) {
    return "result before completion";
  }
  if (op.cancelReason !== null && typeof op.cancelReason !== "string") return "cancelReason";
  if (op.state !== "cancelled" && op.cancelReason !== null) return "cancelReason before cancellation";
  return null;
};

const settlementProblem = (s: any, opId: string): string | null => {
  if (!record(s) || s.opId !== opId || typeof s.settled !== "boolean" || !count(s.createdAt)) return "settlement";
  if (s.settled && !["completed", "cancelled"].includes(s.outcome)) return "settlement outcome";
  return null;
};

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

  // The answer must be a whole operation (operationProblem), about the one asked for, in the
  // namespace it was asked in.
  const operation = (data: any, opId: string, namespace?: string): OperationView => {
    const problem = operationProblem(data);
    if (problem) throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: problem });
    if (data.opId !== opId || (namespace !== undefined && data.namespace !== namespace)) {
      throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: "the answer names another operation" });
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
        throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: "the registration differs from the request" });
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
    // `ifPhase` is a recovery runner's observed phase, which the api rechecks in its
    // transaction (`phase-advanced` if it moved); the recovery role must send it.
    cancel: async ({ opId, namespace, reason, ifPhase }: { opId: string; namespace: string; reason: string; ifPhase?: { state: string; ackFinalized: boolean } }) =>
      operation(await call("cancel", { opId, namespace, reason, ...(ifPhase ? { ifPhase } : {}) }), opId, namespace),
    async ackSettled({ opId, namespace, outcome }: { opId: string; namespace: string; outcome: "completed" | "cancelled" }): Promise<Settlement> {
      const data = await call("ack-settled", { opId, namespace, outcome });
      if (settlementProblem(data, opId) || data.settled !== true || data.outcome !== outcome) {
        throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: "the settlement isn't this operation's" });
      }
      return data;
    },
    // Unsettled operations in one namespace created at or before `before`, a page at a time
    // (the recovery runner's discovery). A page may hold no operation and still have a `next`.
    async unsettled({ namespace, before, limit, after = null }: { namespace: string; before: number; limit: number; after?: string | null }): Promise<{ operations: { opId: string; createdAt: number }[]; next: string | null }> {
      const data = await call("unsettled", { namespace, before, limit, after });
      const ops = data?.operations;
      const valid = Array.isArray(ops) && ops.length <= limit && ops.every((o: any) => record(o) && text(o.opId) && count(o.createdAt) && o.createdAt <= before) &&
        (data.next === null || (typeof data.next === "string" && /^[0-9a-f]{64}$/.test(data.next)));
      if (!valid) throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: "unsettled page" });
      return { operations: ops.map((o: any) => ({ opId: o.opId, createdAt: o.createdAt })), next: data.next };
    },
    // The one namespace-discovery read: the operation and its settlement, in the namespace the
    // api's index records.
    async status({ opId }: { opId: string }): Promise<{ operation: OperationView; settlement: Settlement | null }> {
      const data = await call("status", { opId });
      const settlement = data?.settlement ?? null;
      if (settlement !== null && settlementProblem(settlement, opId)) {
        throw new ContinuationCallError("continuation-response-invalid", { temporary: true, message: "settlement" });
      }
      return { operation: operation(data?.operation, opId), settlement };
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
