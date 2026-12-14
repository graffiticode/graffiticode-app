// Model validation (model-validation.ts): when it is used, that it inspects
// every stage, and that it fails closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isConnectionRequiredRefusal, validateByModel, MODEL_VALIDATION_LIMITS } from "../src/lib/code-generation/model-validation.js";
import { dataRequestErrorOf } from "../src/lib/task-api.js";
import { repairable, repairStopFailure, verificationOrigin } from "../src/lib/code-generation/repair-gate.js";

// The api's refusal, exactly (graffiticode packages/api/src/commands/outbox-write-path.spec.js).
const REFUSAL = { message: "Error: this chain writes through a connection; select one", from: -1, to: -1, code: "connection-required", category: "malformed", reason: "connection-required", recovery: { action: "none", operation: null } };
const refused = (errors: unknown[] = [REFUSAL]) => ({ status: 200, body: { status: "success", data: { errors } } });

const TASK = "head+up";
const inspection = (stage: number, over: Record<string, unknown> = {}) => ({
  available: true, lang: "L0176", taskId: TASK, stage, stageCount: 2, kind: "value", revision: "r1", digest: `d${stage}`, model: { kind: "value", digest: `d${stage}`, value: stage }, errors: [], ...over,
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

// Review of #197 (1): an empty object or an array is not a model.
test("a model without its structure or identity fails as malformed", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["an empty object", { model: {} }],
    ["an array", { model: [] }],
    ["an array of models", { model: [{ kind: "value", digest: "d1" }] }],
    ["a string", { model: "text" }],
    ["undefined", { model: undefined }],
    ["a digest that isn't the answer's", { model: { kind: "value", digest: "other" } }],
    ["a kind that isn't the answer's", { model: { kind: "plan", digest: "d1" } }],
    ["no digest", { digest: null }],
    ["no kind", { kind: null }],
    ["no language", { lang: null }],
  ];
  for (const [name, over] of cases) {
    const { result, asked } = await run(stage => inspection(stage, stage === 1 ? over : {}));
    failsAsRequest(result, "model-malformed");
    assert.equal(result.error.statusCode, 502, name);
    assert.deepEqual(asked, [0, 1], name);
  }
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
