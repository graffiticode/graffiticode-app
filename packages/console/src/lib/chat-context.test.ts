// What the editor's chat is told the current code compiles to (console plan,
// chat context): a value model as "model", else the item's /data as "runtime";
// never a plan, another task's or audience's inspection, an error envelope, or
// anything while the program has blocking errors.
import test from "node:test";
import assert from "node:assert/strict";
import { chatDataFor, needsRuntimeData, currentDataJsonOf, isFailedRuntimeData, MAX_CURRENT_DATA_CHARS } from "./chat-context";
import type { ModelChange } from "../components/ModelPanel";

const inspection = (model: unknown, over: Partial<ModelChange["identity"]> = {}): ModelChange => ({
  model,
  diagnostics: [],
  identity: { audience: "u1", taskId: "t1", stage: 0, available: true, reason: null, lang: "0184", kind: (model as any)?.kind ?? null, revision: null, digest: "d1", ...over },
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

// Review of #184: an interpreter's failed run is a 200 whose result carries
// blocking diagnostics, and the Code marks never see them.
test("a failed run (blocking diagnostics, refused, lost, over a limit) is not runtime context", () => {
  const plan = inspection(PLAN);
  const failed = [
    { data: null, errors: [{ message: "fetch failed (503)", from: -1, to: -1 }] },
    { data: null, errors: [{ message: "bad url", severity: "error" }] },
    { data: { rows: [1] }, errors: [{ message: "unreachable", severity: "warning" }, { message: "boom" }] },
    { refused: true, errors: [] },
    { responseLost: true },
    { usageLimitReached: true },
  ];
  for (const runtimeData of failed) {
    assert.equal(isFailedRuntimeData(runtimeData), true, JSON.stringify(runtimeData));
    assert.equal(chatDataFor({ ...at, inspection: plan, runtimeData, blocked: false }), null);
  }
});

test("a warning-only result, and data whose own `errors` field holds no diagnostics, are sent", () => {
  const plan = inspection(PLAN);
  const kept = [
    { rows: [1, 2], errors: [{ message: "3 rows skipped", severity: "warning" }, { message: "cached", severity: "info" }] },
    { form: { errors: ["name is required"] }, errors: ["not a diagnostic", 4] },
  ];
  for (const runtimeData of kept) {
    assert.equal(isFailedRuntimeData(runtimeData), false);
    assert.deepEqual(chatDataFor({ ...at, inspection: plan, runtimeData, blocked: false }), { data: runtimeData, origin: "runtime" });
  }
});

test("scalar values are values: the chat gets them, and the request carries them", () => {
  for (const value of [42, 0, false, "", "text", [], {}]) {
    assert.deepEqual(chatDataFor({ ...at, inspection: inspection({ ...VALUE, value }), runtimeData: undefined, blocked: false }), { data: value, origin: "model" });
    assert.equal(currentDataJsonOf("src", value), JSON.stringify(value));
  }
  assert.deepEqual(chatDataFor({ ...at, inspection: inspection(PLAN), runtimeData: 0, blocked: false }), { data: 0, origin: "runtime" });
});

test("the request carries nothing on a create, for null, for what won't serialize, or past the cap", () => {
  assert.equal(currentDataJsonOf("", 42), null);
  assert.equal(currentDataJsonOf(null, { a: 1 }), null);
  assert.equal(currentDataJsonOf("src", null), null);
  assert.equal(currentDataJsonOf("src", undefined), null);
  assert.equal(currentDataJsonOf("src", () => 1), null);
  const cyclic: any = {}; cyclic.self = cyclic;
  assert.equal(currentDataJsonOf("src", cyclic), null);
  assert.equal(currentDataJsonOf("src", "x".repeat(MAX_CURRENT_DATA_CHARS)), null);
  assert.equal(currentDataJsonOf("src", "x".repeat(MAX_CURRENT_DATA_CHARS - 2)), JSON.stringify("x".repeat(MAX_CURRENT_DATA_CHARS - 2)));
});

test("generateCode sends a scalar with its label, and no label without data", async () => {
  const { generateCode } = await import("../utils/swr/fetchers");
  const g = globalThis as any;
  const original = g.fetch;
  const bodies: any[] = [];
  g.fetch = async (_url: string, init: any) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ src: "x..", taskId: "t", language: "0184" }), { status: 200 });
  };
  try {
    const user = { getToken: async () => "token" };
    await generateCode({ user, prompt: "p", language: "0184", options: {}, currentSrc: "src..", currentData: 0, currentDataOrigin: "model" });
    await generateCode({ user, prompt: "p", language: "0184", options: {}, currentSrc: "src..", currentData: false, currentDataOrigin: "runtime" });
    await generateCode({ user, prompt: "p", language: "0184", options: {}, currentSrc: "", currentData: 42, currentDataOrigin: "model" });
  } finally {
    g.fetch = original;
  }
  assert.deepEqual(bodies.map(b => [b.currentData, b.currentDataOrigin]), [["0", "model"], ["false", "runtime"], [null, undefined]]);
});
