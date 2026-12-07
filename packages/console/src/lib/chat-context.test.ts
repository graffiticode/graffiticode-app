// What the editor's chat is told the current code compiles to (console plan,
// chat context): a value model as "model", else the item's /data as "runtime";
// never a plan, another task's or audience's inspection, an error envelope, or
// anything while the program has blocking errors.
import test from "node:test";
import assert from "node:assert/strict";
import { chatDataFor, needsRuntimeData } from "./chat-context";
import type { ModelChange } from "../components/ModelPanel";

const inspection = (model: unknown, over: Partial<ModelChange["identity"]> = {}): ModelChange => ({
  model,
  diagnostics: [],
  identity: { audience: "u1", taskId: "t1", stage: 0, available: true, lang: "0184", kind: (model as any)?.kind ?? null, revision: null, digest: "d1", ...over },
});
const VALUE = { lang: "0184", kind: "value", digest: "d1", value: { type: "bar", rows: [1, 2] } };
const PLAN = { lang: "0185", kind: "plan", digest: "d2", program: { op: "fetch" } };
const at = { taskId: "t1", audience: "u1" };

test("a value model is sent as the model, without its wrapper, and needs no /data", () => {
  const i = inspection(VALUE);
  assert.deepEqual(chatDataFor({ ...at, inspection: i, runtimeData: undefined, blocked: false }), { data: VALUE.value, origin: "model" });
  assert.equal(needsRuntimeData({ ...at, inspection: i }), false);
});

test("a plan model is never sent: the runtime result is, labelled runtime", () => {
  const i = inspection(PLAN);
  assert.equal(needsRuntimeData({ ...at, inspection: i }), true);
  assert.equal(chatDataFor({ ...at, inspection: i, runtimeData: undefined, blocked: false }), null);
  assert.deepEqual(chatDataFor({ ...at, inspection: i, runtimeData: { rows: [3] }, blocked: false }), { data: { rows: [3] }, origin: "runtime" });
});

test("an unavailable inspection falls back to the runtime result", () => {
  const i = inspection(null, { available: false, kind: null });
  assert.equal(needsRuntimeData({ ...at, inspection: i }), true);
  assert.deepEqual(chatDataFor({ ...at, inspection: i, runtimeData: { items: ["a"] }, blocked: false }), { data: { items: ["a"] }, origin: "runtime" });
});

test("blocking errors, error envelopes and null data send nothing", () => {
  assert.equal(chatDataFor({ ...at, inspection: inspection(VALUE), runtimeData: undefined, blocked: true }), null);
  const plan = inspection(PLAN);
  assert.equal(chatDataFor({ ...at, inspection: plan, runtimeData: null, blocked: false }), null);
  assert.equal(chatDataFor({ ...at, inspection: plan, runtimeData: { status: "error", error: { code: 500 } }, blocked: false }), null);
  assert.equal(chatDataFor({ ...at, inspection: plan, runtimeData: { data: { status: "error", error: { code: 401 } } }, blocked: false }), null);
});

test("another task's or another audience's inspection is never used", () => {
  const i = inspection(VALUE);
  for (const other of [{ taskId: "t2", audience: "u1" }, { taskId: "t1", audience: "u2" }, { taskId: null, audience: "u1" }]) {
    assert.equal(chatDataFor({ ...other, inspection: i, runtimeData: { x: 1 }, blocked: false }), null);
    assert.equal(needsRuntimeData({ ...other, inspection: i }), false);
  }
  assert.equal(chatDataFor({ ...at, inspection: null, runtimeData: { x: 1 }, blocked: false }), null);
});
