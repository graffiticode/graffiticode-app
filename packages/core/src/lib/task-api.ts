// Task API primitives: parse source to an AST pool, post a task, read compiled
// data. Extracted from pages/api/resolvers.ts so the code-generation layer can
// reach them without importing a Next.js API module — resolvers.ts imports the
// generation service, so the reverse edge would be a cycle.
//
// resolvers.ts re-exports all three, so its own call sites and any external
// importer keep working unchanged.
import bent from "bent";
import { categoryForStatus, categoryOf, errorExtensions, isReason, recoveryOf, type FailureCategory, type Recovery } from "./public-error.js";
import { diagnosticOrigin } from "./code-generation/repair-gate.js";
import { parser } from "@graffiticode/parser";
import {
  getBaseUrlForApi,
  getLanguageLexicon,
  languageOfflineMessage,
  isLanguageOfflineError,
} from "./api.js";
import { withApiIdentity } from "./api-identity.js";

function buildParseCallbacks(
  { publicValues = {} }:
  { publicValues?: Record<string, string> } = {},
) {
  return {
    // Private values are retired (capability spec SECRET-01): credentials
    // never enter a task AST, so `get-val-private` bakes "" — the value such
    // programs already received, since nothing supplies private values — and
    // the console holds no encryption key.
    GET_VAL_PRIVATE: (_name: string) => "",
    GET_VAL_PUBLIC: (name: string) => {
      const result = publicValues[name] || "";
      console.log("GET_VAL_PUBLIC()", "name:", name, "result:", result);
      return result;
    },
  };
}

export async function parseCode(
  { lang, src, publicValues = {}, accessToken }:
  { lang: string; src: string; publicValues?: Record<string, string>; accessToken?: string },
) {
  try {
    const lexicon = await getLanguageLexicon(lang, accessToken);
    if (!lexicon) {
      // lexicon.json couldn't be fetched — treat the language service as offline.
      // `unavailable`: not the program's error (error handling 3e: never repaired).
      return { code: null, errors: [{ message: languageOfflineMessage(lang), from: -1, to: -1 }], unavailable: true as const };
    }
    const nodePool = await parser.parse(lang, src, lexicon, buildParseCallbacks({ publicValues }));

    // Scan the AST pool for ERROR nodes
    const errors: Array<{ message: string; from: number; to: number }> = [];
    for (const key of Object.keys(nodePool)) {
      if (key === "root") continue;
      const node = nodePool[key];
      if (node && node.tag === "ERROR") {
        // ERROR node elts: [STR_nid, NUM_nid(from), NUM_nid(to)]
        const msgNode = nodePool[node.elts[0]];
        const fromNode = nodePool[node.elts[1]];
        const toNode = nodePool[node.elts[2]];
        const message = typeof msgNode === "string" ? msgNode
          : (msgNode?.tag === "STR" ? msgNode.elts[0] : String(msgNode));
        const from = typeof fromNode === "number" ? fromNode
          : (fromNode?.tag === "NUM" ? Number(fromNode.elts[0]) : -1);
        const to = typeof toNode === "number" ? toNode
          : (toNode?.tag === "NUM" ? Number(toNode.elts[0]) : -1);
        errors.push({ message, from, to });
      }
    }

    if (errors.length > 0) {
      return { code: null, errors };
    }
    return { code: JSON.stringify(nodePool), errors: null };
  } catch (err) {
    if (isLanguageOfflineError(err)) {
      return { code: null, errors: [{ message: languageOfflineMessage(lang), from: -1, to: -1 }], unavailable: true as const };
    }
    return { code: null, errors: [{ message: err.message || "Parse error", from: -1, to: -1 }] };
  }
}

const postApiJSON = async (path: string, body: any, headers?: Record<string, string>) =>
  (bent(getBaseUrlForApi(), "POST", "json") as any)(path, body, await withApiIdentity(headers, { path }));

export async function postTask({ auth, task, ephemeral, isPublic }) {
  try {
    const storageType = (ephemeral && "ephemeral") || "persistent";
    const headers = {
      Authorization: auth.token,
      "x-graffiticode-storage-type": storageType,
    };
    if (isPublic) {
      delete headers.Authorization;
    }
    const { data } = await postApiJSON("/task", { task }, headers);
    return data;
  } catch (x) {
    console.error("postTask()", "ERROR", x);
    const message = x && typeof x === "object" && "message" in x
      ? String((x as { message: unknown }).message)
      : "task post failed";
    throw new Error(`postTask: ${message}`);
  }
}

// Runs a program through a connection: the compile that executes its protected
// calls (item-bank saves included) and stores the result views then show. The
// idempotency key names this write; the same key never writes twice. Error
// statuses come back as the api's JSON body rather than a throw, so the caller
// can report the api's own message.
export async function compileThroughConnection(
  { authToken, id, connectionId, idempotencyKey }:
  { authToken: string; id: string; connectionId: string; idempotencyKey: string },
) {
  const post = bent(getBaseUrlForApi(), "POST", "json", 200, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503, await withApiIdentity({
    authorization: authToken,
    "x-graffiticode-storage-type": "persistent",
  }, { path: "/compile" }));
  return await post("/compile", { id, data: {}, connectionId, idempotencyKey }) as any;
}

// The api's command contract version header (graffiticode
// packages/api/docs/command.md). Version 2 is D-4's nonblocking submission:
// the api answers 202 `pending` once the command is allocated, and the
// command runs on its own. Without the header the api serves version 1.
export const COMMAND_VERSION_HEADER = "X-Graffiticode-Command-Version";
export type CommandVersion = 1 | 2;

// Runs a program's writes as a command (C6, D3; api POST /command): the api
// allocates or finds the command for this key and answers
// `{ commandId, outcome, result, statusUrl }`, or, for a key the legacy path
// holds, `{ protocol: "legacy", outcome, … }`. The same key never writes
// twice. A chain with no write is refused (`no-effects`, or
// `commands-not-enabled` for a language whose saves aren't commands), and the
// caller compiles it through the connection instead. Error statuses come back
// as the api's JSON body rather than a throw, with the HTTP status beside it.
// `version`: 2 sends the version header, and the answer is 202 while the
// command is pending; anything else sends none (version 1, which runs the
// command before answering). 202 is accepted either way.
export async function postCommandAnswer(
  { authToken, id, connectionId, idempotencyKey, version = 1 }:
  { authToken: string; id: string; connectionId: string; idempotencyKey: string; version?: CommandVersion },
): Promise<{ httpStatus: number; body: any }> {
  const post = bent(getBaseUrlForApi(), "POST", 200, 202, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503, await withApiIdentity({
    accept: "application/json",
    authorization: authToken,
    ...(version === 2 ? { [COMMAND_VERSION_HEADER]: "2" } : {}),
  }, { path: "/command" }));
  const res = await post("/command", { id, data: {}, connectionId, idempotencyKey }) as any;
  return { httpStatus: res.statusCode, body: await res.json() };
}

// postCommandAnswer's body alone.
export async function postCommand(args: { authToken: string; id: string; connectionId: string; idempotencyKey: string; version?: CommandVersion }) {
  return (await postCommandAnswer(args)).body;
}

// A command's current outcome (api GET /command/:id, the statusUrl
// postCommand answered with), for its own user. Never with a version header:
// a status read is the same under every version, and a version-1 read is
// still served after the api is rolled back to a revision without version 2.
export async function getCommand({ authToken, statusUrl }: { authToken: string; statusUrl: string }) {
  const get = bent(getBaseUrlForApi(), "GET", "json", 200, 401, 404, 429, 500, 502, 503, await withApiIdentity({
    authorization: authToken,
  }, { path: statusUrl }));
  return await get(statusUrl) as any;
}

// Compiles a task afresh instead of answering from the compile cache, and
// stores the new result (api GET /data?refresh=1, which requires a signed-in
// caller). The token travels in a header, never the URL, so it stays out of
// request logs. Error statuses come back as the api's JSON body.
export async function recompileTask({ authToken, id }: { authToken: string; id: string }) {
  const get = bent(getBaseUrlForApi(), "GET", "json", 200, 400, 401, 403, 404, 429, 500, 502, 503, await withApiIdentity({
    authorization: authToken,
  }, { path: "/data" }));
  return await get(`/data?id=${encodeURIComponent(id)}&refresh=1`) as any;
}

// A network error's code (ECONNREFUSED, UND_ERR_SOCKET, ...), never its
// message, or "unknown".
const networkCodeOf = (x: unknown): string => {
  const code = (x as { cause?: { code?: unknown }; code?: unknown })?.cause?.code ?? (x as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "unknown";
};

// A compile as code generation's verification reads it (error handling 3e):
// the HTTP status and the body, whatever the status, so a refusal keeps its
// status, reason and recovery instead of reading as no answer (getData
// returns nothing for any non-200). `body` is null when there was no answer.
// `bodyLost`: the headers arrived but the body didn't (the connection ended
// mid-body, or what arrived wasn't the JSON the api always sends): the answer
// was lost, never taken as an empty one (review of #151).
export async function getDataForVerification({ authToken, id, connectionId = null }: { authToken: string; id: string; connectionId?: string | null }): Promise<{ status: number; body: any; bodyLost?: true }> {
  // Logs carry fixed markers, the status and a network error code only: an
  // exception's message can quote the response (a JSON parse error does).
  // The token travels in a header, never the URL, so it stays out of request
  // logs.
  let res: Response;
  try {
    const connection = connectionId ? `&connection=${encodeURIComponent(connectionId)}` : "";
    res = await fetch(`${getBaseUrlForApi()}/data?id=${encodeURIComponent(id)}${connection}`, {
      headers: await withApiIdentity({ authorization: authToken }, { path: "/data" }),
    });
  } catch (x) {
    console.log("getDataForVerification()", "no answer", networkCodeOf(x));
    return { status: 0, body: null };
  }
  try {
    return { status: res.status, body: await res.json() };
  } catch {
    console.log("getDataForVerification()", "body lost", res.status);
    return { status: res.status, body: null, bodyLost: true };
  }
}

// A data request that failed (error handling 3d, review of #153): the api
// refused it, didn't answer, or its answer was lost. Told apart from a
// successful answer, even one whose data is null. Its GraphQL extensions are
// the public fields: the api's reason, category and recovery when it sent
// them; otherwise the category from the status, and a recovery of its own
// only where one is safe to state — retry-same-key for an outage (reading
// data again is harmless), reauthenticate for a credential refused.
export class DataRequestError extends Error {
  readonly code = "data_request_failed";
  readonly status: number;
  readonly extensions: Record<string, unknown>;
  constructor({ message, status, reason, category, recovery }: { message: string; status: number; reason?: string | null; category: FailureCategory; recovery: Recovery }) {
    super(message);
    this.name = "DataRequestError";
    this.status = status;
    this.extensions = { ...errorExtensions({ code: this.code, reason: reason ?? null, category, recovery }), status };
  }
}

const DATA_RETRY: Recovery = Object.freeze({ action: "retry-same-key", operation: null }) as Recovery;
const DATA_REAUTHENTICATE: Recovery = Object.freeze({ action: "reauthenticate", operation: null }) as Recovery;

export function dataRequestErrorOf(answered: { status: number; body: any; bodyLost?: true }): DataRequestError {
  const error = answered.body?.error && typeof answered.body.error === "object" ? answered.body.error : {};
  const unanswered = answered.status === 0 || answered.bodyLost === true;
  const category: FailureCategory = unanswered ? "unavailable" : categoryOf(error.category) ?? categoryForStatus(answered.status);
  const recovery = (!unanswered && recoveryOf(error.recovery))
    || (category === "unavailable" ? DATA_RETRY : category === "authentication" ? DATA_REAUTHENTICATE : { action: "none", operation: null } as Recovery);
  const message = answered.status === 0 ? "The data service didn't answer."
    : answered.bodyLost ? "The data service's answer was cut off."
      : typeof error.message === "string" && error.message ? error.message.slice(0, 500)
        : `The data service refused the request (${answered.status}).`;
  return new DataRequestError({ message, status: answered.status, reason: !unanswered && isReason(error.reason) ? error.reason : null, category, recovery });
}

// A data read that took longer than the caller can wait (revise's five
// seconds, app#154): unanswered, so reading again is safe.
export function dataTimeoutError(seconds: number): DataRequestError {
  return new DataRequestError({ message: `The item's compiled data didn't arrive within ${seconds} seconds.`, status: 0, category: "unavailable", recovery: DATA_RETRY });
}

// A 200 whose compile the language refused or whose answer was lost (the
// envelope's `refused` / `responseLost` flags, error handling 1c): a request
// failure, not the program's own diagnostics (code generation's repair gate
// reads the same flags first, 3e). null for anything else, diagnostics
// included. Its reason, category and recovery come only from a diagnostic
// the repair gate calls a request's (diagnosticOrigin), never from the
// program's own: a source diagnostic would say edit-source for a failure no
// edit can fix (review of #162). Without one, a lost answer may be read again
// and a refusal is final.
export function compileRequestFailureOf(data: unknown): DataRequestError | null {
  if (!data || typeof data !== "object") return null;
  const envelope = data as { refused?: unknown; responseLost?: unknown; errors?: unknown };
  const lost = envelope.responseLost === true;
  if (!lost && envelope.refused !== true) return null;
  const diagnostics = Array.isArray(envelope.errors) ? envelope.errors.filter((d): d is Record<string, unknown> => !!d && typeof d === "object") : [];
  const request: any = diagnostics.find(d => diagnosticOrigin(d) === "request") ?? {};
  const category: FailureCategory = categoryOf(request.category) ?? (lost ? "unavailable" : "permission");
  const recovery = recoveryOf(request.recovery) ?? (lost ? DATA_RETRY : { action: "none", operation: null } as Recovery);
  const reason = isReason(request.reason) ? request.reason : isReason(request.code) ? request.code : null;
  const message = lost ? "The item's compile didn't answer, so its data isn't available." : "The item's compile was refused, so its data isn't available.";
  return new DataRequestError({ message, status: 200, reason, category, recovery });
}

// An item's compiled data: the envelope's `data` (null is a valid answer) on
// a 200; a DataRequestError otherwise, never undefined (getData's way, which
// read a refused request as no data).
export async function readCompiledData({ authToken, id, connectionId = null }: { authToken: string; id: string; connectionId?: string | null }) {
  const answered = await getDataForVerification({ authToken, id, connectionId });
  if (answered.status === 200 && !answered.bodyLost && answered.body && typeof answered.body === "object") return answered.body.data ?? null;
  throw dataRequestErrorOf(answered);
}

// One stage's compiler model, as GET /model answers it (console Model tab,
// plan PR B/C): the whole inspection, diagnostics included, since a reader
// that kept only `model` would drop them. `available: false` (a stage with no
// model to inspect) and a model with blocking diagnostics are answers; only a
// request that failed (refused, unanswered, its answer lost) throws, as a
// DataRequestError. `errors` keeps the api's name for the diagnostics.
export type ModelInspection = {
  available: boolean;
  reason?: string;
  lang: string | null;
  taskId: string;
  stage: number;
  stageCount: number;
  kind: "value" | "plan" | null;
  revision: string | null;
  digest: string | null;
  model: unknown;
  errors: unknown[];
};

// A diagnostic as the api reports one: an object with a string message, and a
// severity, when it has one, that is a string. Anything else in `errors` makes
// the whole answer malformed: it is never dropped or read as no diagnostics.
export const isDiagnostic = (d: unknown): boolean =>
  Boolean(d) && typeof d === "object" && !Array.isArray(d)
  && typeof (d as { message?: unknown }).message === "string"
  && ((d as { severity?: unknown }).severity === undefined || typeof (d as { severity?: unknown }).severity === "string");

const stringOrNull = (v: unknown) => v === null || typeof v === "string";

// GET /model's answer, read strictly: every field the api sends, with its
// type. A missing or mistyped field, an unknown kind, a model that isn't an
// object (or null), or a diagnostic that isn't one makes it malformed (null),
// never a coerced default.
const modelInspectionOf = (data: any): ModelInspection | null => {
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.available !== "boolean") return null;
  if (!Number.isInteger(data.stage) || !Number.isInteger(data.stageCount)) return null;
  if (typeof data.taskId !== "string" || !data.taskId) return null;
  if (data.reason !== undefined && typeof data.reason !== "string") return null;
  if (!stringOrNull(data.lang) || !stringOrNull(data.revision) || !stringOrNull(data.digest)) return null;
  if (data.kind !== null && data.kind !== "value" && data.kind !== "plan") return null;
  if (data.model !== null && (typeof data.model !== "object" || Array.isArray(data.model))) return null;
  if (!Array.isArray(data.errors) || !data.errors.every(isDiagnostic)) return null;
  return {
    available: data.available,
    ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
    lang: data.lang,
    taskId: data.taskId,
    stage: data.stage,
    stageCount: data.stageCount,
    kind: data.kind,
    revision: data.revision,
    digest: data.digest,
    model: data.model,
    errors: data.errors,
  };
};

// A 200 whose inspection isn't one: the api's answer, not the program's, and
// not a lost one either.
const malformedModelAnswer = () => new DataRequestError({
  message: "The data service's model answer was malformed.",
  status: 502,
  reason: "model-malformed",
  category: "unavailable",
  recovery: DATA_RETRY,
});

export async function getApiModel({ authToken, id, stage = 0 }: { authToken: string; id: string; stage?: number }): Promise<ModelInspection> {
  let res: Response;
  try {
    res = await fetch(`${getBaseUrlForApi()}/model?id=${encodeURIComponent(id)}&stage=${encodeURIComponent(String(stage))}`, {
      headers: await withApiIdentity({ Authorization: authToken }, { path: "/model" }),
    });
  } catch (x) {
    console.log("getApiModel()", "no answer", networkCodeOf(x));
    throw dataRequestErrorOf({ status: 0, body: null });
  }
  let body: any;
  try {
    body = await res.json();
  } catch {
    console.log("getApiModel()", "body lost", res.status);
    throw dataRequestErrorOf({ status: res.status, body: null, bodyLost: true });
  }
  if (res.status === 200 && body?.status === "success") {
    const inspection = modelInspectionOf(body.data);
    if (inspection) return inspection;
    console.log("getApiModel()", "malformed answer", res.status);
    throw malformedModelAnswer();
  }
  throw dataRequestErrorOf({ status: res.status, body });
}

// With a connection, this is a view of the caller's stored result for the
// item through that connection: the gateway never runs the program for it.
// The token travels in a header, never the URL.
export async function getData({ authToken, id, connectionId = null }: { authToken: string; id: string; connectionId?: string | null }) {
  try {
    const baseUrl = getBaseUrlForApi();
    const get = bent(baseUrl, "GET", "json", 200, await withApiIdentity({ authorization: authToken }, { path: "/data" }));
    const connection = connectionId ? `&connection=${encodeURIComponent(connectionId)}` : "";
    const resp = await get(`/data?id=${encodeURIComponent(id)}${connection}`);
    return resp.data;
  } catch (x) {
    console.log("getData()", "ERROR", x);
  }
}
