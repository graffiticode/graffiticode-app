// Model validation (model-validation.ts): when it is used, that it inspects
// every stage, and that it fails closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isConnectionRequiredRefusal, modelProblem, validateByModel, MODEL_VALIDATION_LIMITS } from "../src/lib/code-generation/model-validation.js";
import { dataRequestErrorOf } from "../src/lib/task-api.js";
import { repairable, repairStopFailure, verificationOrigin } from "../src/lib/code-generation/repair-gate.js";

// The api's refusal, exactly (graffiticode packages/api/src/commands/outbox-write-path.spec.js).
const REFUSAL = { message: "Error: this chain writes through a connection; select one", from: -1, to: -1, code: "connection-required", category: "malformed", reason: "connection-required", recovery: { action: "none", operation: null } };
const refused = (errors: unknown[] = [REFUSAL]) => ({ status: 200, body: { status: "success", data: { errors } } });

const TASK = "head+up";
const inspection = (stage: number, over: Record<string, unknown> = {}) => ({
  available: true, lang: "L0176", taskId: TASK, stage, stageCount: 2, kind: "value", revision: "r1", digest: `d${stage}`, model: { lang: "0176", kind: "value", digest: `d${stage}`, value: stage }, errors: [], ...over,
});
const deps = (answer: (stage: number) => any) => {
  const asked: number[] = [];
  return {
    asked,
    deps: {
      getApiModel: async ({ stage = 0 }: { stage?: number }) => { asked.push(stage); const a = answer(stage); if (a instanceof Error) throw a; return a; },
      log: () => {},
    } as any,
  };
};
const run = (answer: (stage: number) => any) => {
  const d = deps(answer);
  return validateByModel({ authToken: "tok", taskId: TASK }, d.deps).then(result => ({ result: result as any, asked: d.asked }));
};

test("triggers only on the structured connection-required refusal", () => {
  assert.equal(isConnectionRequiredRefusal(refused()), true);
  assert.equal(isConnectionRequiredRefusal(refused([REFUSAL, { ...REFUSAL, message: "another stage" }])), true);
  // Another code, even with the same words; a mix; none; a program's own error.
  assert.equal(isConnectionRequiredRefusal(refused([{ ...REFUSAL, code: "connections-unavailable" }])), false);
  assert.equal(isConnectionRequiredRefusal(refused([REFUSAL, { message: "Undefined reference", from: 0, to: 3 }])), false);
  assert.equal(isConnectionRequiredRefusal(refused([])), false);
  assert.equal(isConnectionRequiredRefusal(refused([{ message: REFUSAL.message, from: -1, to: -1 }])), false);
  // Not a 200 success envelope, an answer cut off, or one that carries data.
  assert.equal(isConnectionRequiredRefusal({ status: 409, body: { status: "error", error: { reason: "connection-required" } } }), false);
  assert.equal(isConnectionRequiredRefusal({ status: 200, body: null, bodyLost: true }), false);
  assert.equal(isConnectionRequiredRefusal({ status: 200, body: { status: "success", data: { data: { x: 1 }, errors: [REFUSAL] } } }), false);
  assert.equal(isConnectionRequiredRefusal(null), false);
});

test("inspects every stage, and records model validation, not an execution", async () => {
  const { result, asked } = await run(stage => inspection(stage, stage === 1 ? { errors: [{ message: "note", severity: "warning" }] } : {}));
  assert.deepEqual(asked, [0, 1]);
  assert.deepEqual(result.errors, []);
  assert.equal(result.data, null);
  assert.equal(result.status, undefined);
  assert.equal(result.taskId, TASK);
  assert.equal(result.modelValidation, true);
  assert.deepEqual(result.validation, {
    kind: "model", executed: false, stages: 2,
    models: [0, 1].map(stage => ({ stage, lang: "L0176", kind: "value", revision: "r1", digest: `d${stage}` })),
    warnings: [{ message: "note", severity: "warning" }],
    limits: MODEL_VALIDATION_LIMITS,
  });
  assert.match(MODEL_VALIDATION_LIMITS, /no stage was run/);
  assert.match(MODEL_VALIDATION_LIMITS, /cross-stage compatibility/);
});

const failsAsRequest = (result: any, reason?: string) => {
  assert.equal(result.status, "error");
  assert.equal(result.modelValidation, true);
  assert.equal(result.validation, undefined);
  assert.equal(result.origin, "request");
  assert.equal(repairable(result), false);
  if (reason) assert.equal(result.error.reason, reason);
};

test("an unsupported stage fails, and later stages aren't read", async () => {
  const { result, asked } = await run(stage => (stage === 0
    ? inspection(0, { available: false, reason: "model-inspection-unsupported", kind: null, model: null })
    : inspection(stage)));
  failsAsRequest(result, "model-inspection-unsupported");
  assert.deepEqual(asked, [0]);
});

test("a missing model fails", async () => {
  const { result } = await run(stage => inspection(stage, stage === 1 ? { model: null } : {}));
  failsAsRequest(result, "model-missing");
});

// Review of #197 (rounds 1 and 2): a model has the kernel's shape
// (Model::from_json) and is the answer's.
const PLAN = { lang: "L0176", kind: "plan" as const, digest: "d1" };
const VALUE = { lang: "L0176", kind: "value" as const, digest: "d1" };
test("modelProblem accepts both kinds in the kernel's shape, a null value included", () => {
  assert.equal(modelProblem({ ...PLAN, model: { lang: "0176", kind: "plan", digest: "d1", program: { root: 1 } } }), null);
  assert.equal(modelProblem({ ...PLAN, model: { lang: "0176", kind: "plan", digest: "d1", program: {}, intents: [{ id: "save" }] } }), null);
  assert.equal(modelProblem({ ...VALUE, model: { lang: "0176", kind: "value", digest: "d1", value: { items: [1] } } }), null);
  // A value model whose value is null is a legitimate model.
  assert.equal(modelProblem({ ...VALUE, model: { lang: "0176", kind: "value", digest: "d1", value: null } }), null);
  // "L0176", "176" and "0176" are one language.
  assert.equal(modelProblem({ ...VALUE, lang: "0176", model: { lang: "L176", kind: "value", digest: "d1", value: 0 } }), null);
});

test("modelProblem rejects malformed plans and values", () => {
  const cases: Array<[string, any, string]> = [
    // The reviewer's two cases: a reported plan whose model has no kind, or an unknown one.
    ["a plan model with no kind", { ...PLAN, model: { digest: "d1" } }, "unknown model kind"],
    ["a plan model of unknown kind", { ...PLAN, model: { digest: "d1", kind: "unknown" } }, "unknown model kind"],
    ["a plan model without its program", { ...PLAN, model: { lang: "0176", kind: "plan", digest: "d1" } }, "plan model without its program"],
    ["a plan model carrying a value instead", { ...PLAN, model: { lang: "0176", kind: "plan", digest: "d1", value: 1 } }, "plan model without its program"],
    ["a value model without its value", { ...VALUE, model: { lang: "0176", kind: "value", digest: "d1" } }, "value model without its value"],
    ["a value model carrying a program instead", { ...VALUE, model: { lang: "0176", kind: "value", digest: "d1", program: {} } }, "value model without its value"],
    ["a value reported as a plan", { ...PLAN, model: { lang: "0176", kind: "value", digest: "d1", value: 1 } }, "kind mismatch"],
    ["a plan reported as a value", { ...VALUE, model: { lang: "0176", kind: "plan", digest: "d1", program: {} } }, "kind mismatch"],
    ["a kind in other case", { ...PLAN, model: { lang: "0176", kind: "Plan", digest: "d1", program: {} } }, "unknown model kind"],
    ["another language", { ...PLAN, model: { lang: "0177", kind: "plan", digest: "d1", program: {} } }, "language mismatch"],
    ["a model with no language", { ...PLAN, model: { kind: "plan", digest: "d1", program: {} } }, "model has no language"],
    ["a model whose language isn't a string", { ...PLAN, model: { lang: 176, kind: "plan", digest: "d1", program: {} } }, "model has no language"],
    ["another digest", { ...PLAN, model: { lang: "0176", kind: "plan", digest: "d2", program: {} } }, "digest mismatch"],
    ["intents that aren't a list", { ...PLAN, model: { lang: "0176", kind: "plan", digest: "d1", program: {}, intents: {} } }, "intents not a list"],
    ["an empty object", { ...PLAN, model: {} }, "unknown model kind"],
    ["an array", { ...PLAN, model: [] }, "not an object"],
    ["no reported kind", { ...PLAN, kind: null, model: { lang: "0176", kind: "plan", digest: "d1", program: {} } }, "no kind"],
    ["no reported digest", { ...PLAN, digest: null, model: { lang: "0176", kind: "plan", digest: "d1", program: {} } }, "no digest"],
    ["no reported language", { ...PLAN, lang: null, model: { lang: "0176", kind: "plan", digest: "d1", program: {} } }, "no language"],
  ];
  for (const [name, inspection, problem] of cases) assert.equal(modelProblem(inspection), problem, name);
});

test("a model without its structure or identity fails validation as malformed", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["an empty object", { model: {} }],
    ["an array", { model: [] }],
    ["a string", { model: "text" }],
    ["undefined", { model: undefined }],
    ["no kind", { model: { lang: "0176", digest: "d1", value: 1 } }],
    ["an unknown kind", { model: { lang: "0176", kind: "unknown", digest: "d1", value: 1 } }],
    ["no value", { model: { lang: "0176", kind: "value", digest: "d1" } }],
    ["another language", { model: { lang: "0177", kind: "value", digest: "d1", value: 1 } }],
    ["a digest that isn't the answer's", { model: { lang: "0176", kind: "value", digest: "other", value: 1 } }],
    ["a kind that isn't the answer's", { model: { lang: "0176", kind: "plan", digest: "d1", program: {} } }],
  ];
  for (const [name, over] of cases) {
    const { result, asked } = await run(stage => inspection(stage, stage === 1 ? over : {}));
    failsAsRequest(result, "model-malformed");
    assert.equal(result.error.statusCode, 502, name);
    assert.deepEqual(asked, [0, 1], name);
  }
  // A null value passes validation, and is recorded.
  const { result } = await run(stage => inspection(stage, stage === 1 ? { model: { lang: "0176", kind: "value", digest: "d1", value: null } } : {}));
  assert.equal(result.validation?.stages, 2);
});

test("a malformed answer fails: another task, another stage, or a stage count that changes", async () => {
  for (const over of [{ taskId: "other" }, { stage: 7 }, { stageCount: 0 }, { stageCount: 1.5 }]) {
    const { result } = await run(stage => inspection(stage, over));
    failsAsRequest(result, "model-malformed");
  }
  const { result } = await run(stage => inspection(stage, stage === 1 ? { stageCount: 3 } : {}));
  failsAsRequest(result, "model-malformed");
});

test("an unavailable model service fails as the request's, retryable as /data's is", async () => {
  for (const answered of [{ status: 0, body: null }, { status: 200, body: null, bodyLost: true as const }, { status: 503, body: { status: "error", error: { message: "down" } } }]) {
    const { result } = await run(() => dataRequestErrorOf(answered));
    failsAsRequest(result);
    assert.equal(result.error.category, "unavailable");
    assert.equal(verificationOrigin(result), "request");
  }
});

test("an authentication refusal is kept: reauthenticate, never repaired", async () => {
  const { result } = await run(() => dataRequestErrorOf({ status: 401, body: { status: "error", error: { message: "token expired", reason: "token-expired", category: "authentication" } } }));
  failsAsRequest(result, "token-expired");
  assert.equal(result.error.statusCode, 401);
  assert.equal(result.error.category, "authentication");
  assert.deepEqual(result.error.recovery, { action: "reauthenticate", operation: null });
  assert.equal(repairStopFailure(result, "request").recovery.action, "reauthenticate");
});

test("a blocking diagnostic fails, and is the program's to repair; a warning alone doesn't", async () => {
  const blocking = { message: "Undefined reference 'foo'.", from: 0, to: 3 };
  const { result, asked } = await run(stage => inspection(stage, { model: null, errors: [blocking, { message: "fine", severity: "info" }] }));
  assert.equal(result.status, "error");
  assert.deepEqual(result.errors, [blocking]);
  assert.equal(result.validation, undefined);
  assert.equal(repairable(result), true);
  assert.deepEqual(asked, [0]);
  // A blocking diagnostic with severity "error" blocks too.
  const { result: severe } = await run(stage => inspection(stage, { errors: [{ message: "bad", severity: "error" }] }));
  assert.equal(severe.status, "error");
});

test("anything else thrown is not swallowed", async () => {
  await assert.rejects(run(() => new TypeError("bug")), /bug/);
});
