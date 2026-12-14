// Model validation: code generation's check of a program the api won't run
// without a connection.
//
// Verification reads the program's data with GET /data and no connection. For
// a chain that writes through a connection (an L0176 `save-to-itembank`) the
// api's command bridge refuses that read, structured: one or more diagnostics
// with code `connection-required`. It runs nothing and asks Policy nothing. A
// program that saves could therefore never pass verification.
//
// For that refusal, and only that one, the program is checked instead with
// GET /model, one stage at a time. The api's model route never calls the bridge
// or Policy, and compiles `form: "model"`: diagnostics, without evaluating. It
// fails closed: an unsupported, missing, malformed or unavailable model fails
// the check, as does a blocking diagnostic. A model must have the kernel's
// shape and be the answer's: its kind, digest and language (modelProblem); a malformed diagnostic makes the
// whole answer malformed (task-api.ts), never an empty list.
//
// Every result carries `modelValidation: true`: code generation fails a
// generation whose model still fails after repair, rather than queue a write.
//
// The result is recorded as model validation, not as an execution. It proves
// each stage compiles to a model without a blocking diagnostic. It does not
// prove what the program produces when it runs, or that its stages fit
// together.
import { getApiModel, DataRequestError, type ModelInspection } from "../task-api.js";
import { isBlocking } from "../compile-problems.js";
import { normalizeLang } from "../connectable.js";

export const CONNECTION_REQUIRED = "connection-required";

// What the record says model validation does and doesn't establish.
export const MODEL_VALIDATION_LIMITS = "model validation only: no stage was run; runtime results and cross-stage compatibility are unverified";

export type ModelValidation = {
  kind: "model";
  executed: false;
  stages: number;
  // Each stage's model identity, as the api reported it.
  models: { stage: number; lang: string | null; kind: "value" | "plan" | null; revision: string | null; digest: string | null }[];
  // Non-blocking diagnostics (warnings, notes), kept for the record.
  warnings: unknown[];
  limits: string;
};

// The api's structured refusal of a connectionless read of a chain that writes
// through a connection: a 200 envelope whose every diagnostic carries that
// code, and no data. Nothing else, however worded, triggers model validation.
export function isConnectionRequiredRefusal(answered: { status: number; body: any; bodyLost?: true } | null | undefined): boolean {
  if (!answered || answered.bodyLost || answered.status !== 200) return false;
  const body = answered.body;
  if (!body || typeof body !== "object" || body.status !== "success") return false;
  const data = body.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (data.data !== undefined && data.data !== null) return false;
  const errors = data.errors;
  return Array.isArray(errors) && errors.length > 0
    && errors.every((e: any) => e && typeof e === "object" && e.code === CONNECTION_REQUIRED);
}

// A request's failure (not the program's): repair stops on it (repair-gate.ts
// reads `origin` first), in the shape verification already returns for a
// refused /data read.
const requestFailure = (taskId: string, message: string, fields: Record<string, unknown> = {}) => ({
  modelValidation: true as const,
  status: "error",
  error: { message, ...fields },
  data: null,
  errors: [],
  origin: "request" as const,
  taskId,
});

const fromDataRequestError = (taskId: string, e: DataRequestError) => {
  const { reason, category, recovery } = e.extensions as { reason?: unknown; category?: unknown; recovery?: unknown };
  return requestFailure(taskId, e.message, {
    statusCode: e.status || 503,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof category === "string" ? { category } : {}),
    ...(recovery ? { recovery } : {}),
  });
};

// Why an available, diagnostic-free answer's model isn't a model, or null.
// The shape is the kernel's (l0000 crates/core/src/model.rs Model::from_json):
// an object with a string `lang` and `digest`, `kind` exactly "value" or
// "plan", a value model's `value` (null is a value) or a plan model's
// `program`, and `intents`, when present, a list. It must also be the
// answer's model: the api reports its kind, digest and language beside it
// (data.js buildInspectModel), and the language is compared normalized
// ("L0176" and "0176" are one language). The digest itself is not recomputed
// here: that is the api's and the kernel's check.
const MODEL_KINDS = ["value", "plan"] as const;
const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
export function modelProblem(inspection: Pick<ModelInspection, "lang" | "kind" | "digest" | "model">): string | null {
  const model = inspection.model as Record<string, unknown> | null;
  if (!model || typeof model !== "object" || Array.isArray(model)) return "not an object";
  if (inspection.kind !== "value" && inspection.kind !== "plan") return "no kind";
  if (typeof inspection.digest !== "string" || !inspection.digest) return "no digest";
  if (typeof inspection.lang !== "string" || !inspection.lang) return "no language";
  if (typeof model.kind !== "string" || !(MODEL_KINDS as readonly string[]).includes(model.kind)) return "unknown model kind";
  if (model.kind !== inspection.kind) return "kind mismatch";
  if (typeof model.digest !== "string" || model.digest !== inspection.digest) return "digest mismatch";
  if (typeof model.lang !== "string" || !model.lang) return "model has no language";
  if (normalizeLang(model.lang) !== normalizeLang(inspection.lang)) return "language mismatch";
  if (model.kind === "value" && !own(model, "value")) return "value model without its value";
  if (model.kind === "plan" && !own(model, "program")) return "plan model without its program";
  if (own(model, "intents") && !Array.isArray(model.intents)) return "intents not a list";
  return null;
}

export type ModelValidationDeps = { getApiModel: typeof getApiModel; log: (event: string, fields: Record<string, unknown>) => void };
const DEFAULT_DEPS: ModelValidationDeps = { getApiModel, log: () => {} };

// Every stage of `taskId`, in order, from stage 0 to the stage count the api
// reports. A verification result: success with `validation`, or a failure.
export async function validateByModel({ authToken, taskId }: { authToken: string; taskId: string }, deps: ModelValidationDeps = DEFAULT_DEPS) {
  const models: ModelValidation["models"] = [];
  const warnings: unknown[] = [];
  let stageCount: number | null = null;
  for (let stage = 0; stageCount === null || stage < stageCount; stage++) {
    let inspection: ModelInspection;
    try {
      inspection = await deps.getApiModel({ authToken, id: taskId, stage });
    } catch (e) {
      // Refused (an authentication refusal keeps its reauthenticate), lost or
      // unanswered: the api's own failure, kept as it came.
      if (e instanceof DataRequestError) {
        deps.log("verification.model.failed", { stage, reason: "request", status: e.status });
        return fromDataRequestError(taskId, e);
      }
      throw e;
    }
    // An answer for another task, stage or chain length is not this stage's.
    const malformed = inspection.taskId !== taskId || inspection.stage !== stage
      || !Number.isInteger(inspection.stageCount) || inspection.stageCount < 1
      || (stageCount !== null && inspection.stageCount !== stageCount);
    if (malformed) {
      deps.log("verification.model.failed", { stage, reason: "malformed" });
      return requestFailure(taskId, `The program couldn't be validated: the model answer for stage s${stage} was malformed.`, { statusCode: 502, reason: "model-malformed" });
    }
    stageCount = inspection.stageCount;
    if (!inspection.available) {
      deps.log("verification.model.failed", { stage, reason: inspection.reason ?? "unavailable" });
      return requestFailure(taskId, `The program couldn't be validated: stage s${stage} (${inspection.lang ?? "unknown language"}) has no model to inspect.`, { reason: inspection.reason ?? "model-unavailable" });
    }
    // A blocking diagnostic is the program's (or the request's, by its own
    // recovery): returned as a compile's diagnostics, so the repair gate
    // decides as it does for /data's.
    const blocking = inspection.errors.filter(d => isBlocking(d as { severity?: unknown }));
    if (blocking.length > 0) {
      deps.log("verification.model.failed", { stage, reason: "blocking", count: blocking.length });
      return { modelValidation: true as const, status: "error", error: { message: String((blocking[0] as { message?: unknown }).message ?? "The program's model has errors"), details: blocking }, data: null, errors: blocking, taskId };
    }
    if (inspection.model === null) {
      deps.log("verification.model.failed", { stage, reason: "missing" });
      return requestFailure(taskId, `The program couldn't be validated: stage s${stage} returned no model.`, { reason: "model-missing" });
    }
    // The model's structure and identity: an object that carries the digest
    // the answer reports, a known kind that agrees with it, and the stage's
    // language. An empty object, an array or an anonymous model is not a model.
    const problem = modelProblem(inspection);
    if (problem) {
      deps.log("verification.model.failed", { stage, reason: "malformed", problem });
      return requestFailure(taskId, `The program couldn't be validated: the model for stage s${stage} was malformed (${problem}).`, { statusCode: 502, reason: "model-malformed" });
    }
    warnings.push(...inspection.errors);
    models.push({ stage, lang: inspection.lang, kind: inspection.kind, revision: inspection.revision, digest: inspection.digest });
  }
  const validation: ModelValidation = { kind: "model", executed: false, stages: models.length, models, warnings, limits: MODEL_VALIDATION_LIMITS };
  deps.log("verification.model.passed", { stages: models.length });
  // No data: nothing ran. `errors: []` is verification's success.
  return { modelValidation: true as const, data: null, errors: [], taskId, validation };
}
