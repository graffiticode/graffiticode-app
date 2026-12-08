// The `model` query (plan PR C) through a real graphql() execution of its
// schema: model and diagnostics as JSON strings, request failures as GraphQL
// errors. Then [U3] end to end: a 200 with blocking diagnostics, through
// diagnosticsJson, the fetcher's parse, ModelPanel's onModelChange and the
// editor's compile errors, to the Code tab's positioned marks. And where the
// Code marks come from when a stage has no model, and the tab's migration.
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { graphql } from "graphql";
import { makeExecutableSchema } from "@graphql-tools/schema";
import { DataRequestError } from "@graffiticode-app/core/lib/task-api";
import { diagnosticsOf, isPositioned } from "@graffiticode-app/core/lib/compile-problems";
import { MODEL_INSPECTION_TYPE_DEFS, buildModelResolver, parseModelInspection } from "./model-inspection";
import { editorCompileErrors, USAGE_LIMIT_DIAGNOSTIC } from "./editor-diagnostics";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const g = globalThis as any;
for (const k of ["window", "document", "navigator", "HTMLElement", "Node", "Event", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  if (!(k in g) || k === "window" || k === "document") Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;
const React = (await import("react")).default;
g.React = React;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { SWRConfig } = await import("swr");
const { ModelPanel } = await import("../components/ModelPanel");
const { normalizeEditorTab } = await import("../components/Tabs");

const schemaReading = (read: (args: any) => Promise<any>) => makeExecutableSchema({
  typeDefs: `${MODEL_INSPECTION_TYPE_DEFS}
    type Query { model(id: String!, stage: Int): ModelInspection! }`,
  resolvers: { Query: { model: buildModelResolver(read) } },
});
const QUERY = `query getModel($id: String!, $stage: Int) {
  model(id: $id, stage: $stage) { available reason lang taskId stage stageCount kind revision digest modelJson diagnosticsJson }
}`;
const run = async (answer: any, variables: any = { id: "t1" }) => {
  const reads: any[] = [];
  const result: any = await graphql({
    schema: schemaReading(async args => { reads.push(args); if (answer instanceof Error) throw answer; return answer; }),
    source: QUERY,
    variableValues: variables,
    contextValue: { token: "ctx" },
  });
  return { result, reads };
};

const inspection = (over: any = {}) => ({
  available: true, lang: "L0185", taskId: "t1", stage: 0, stageCount: 1, kind: "plan", revision: "r1", digest: "d1",
  model: { steps: [{ fetch: "https://example.test" }] }, errors: [], ...over,
});
const BLOCKING = [
  { message: "unknown word", from: 3, to: 7, severity: "error", code: "unknown-word" },
  { message: "the language refused a value", from: -1, to: -1 },
];

test("a model comes back as a parseable string, its stage defaulting to the head", async () => {
  const { result, reads } = await run(inspection());
  assert.equal(result.errors, undefined);
  assert.deepEqual(reads, [{ ctx: { token: "ctx" }, id: "t1", stage: 0 }]);
  const m = result.data.model;
  assert.equal(typeof m.modelJson, "string");
  assert.deepEqual(JSON.parse(m.modelJson), { steps: [{ fetch: "https://example.test" }] });
  assert.equal(m.diagnosticsJson, "[]");
  assert.deepEqual({ ...m, modelJson: undefined }, {
    available: true, reason: null, lang: "L0185", taskId: "t1", stage: 0, stageCount: 1, kind: "plan", revision: "r1", digest: "d1",
    modelJson: undefined, diagnosticsJson: "[]",
  });
  assert.equal((await run(inspection({ stage: 1, stageCount: 2 }), { id: "t1", stage: 1 })).reads[0].stage, 1);
});

test("a null model comes back as null, and blocking diagnostics keep severity and position", async () => {
  const { result } = await run(inspection({ kind: null, digest: null, model: null, errors: BLOCKING }));
  const m = result.data.model;
  assert.equal(m.modelJson, null);
  const diagnostics = JSON.parse(m.diagnosticsJson);
  assert.deepEqual(diagnostics.map((d: any) => [d.message, d.from, d.to, d.severity]), [["unknown word", 3, 7, "error"], ["the language refused a value", -1, -1, undefined]]);
  assert.equal(diagnostics[0].code, "unknown-word");
});

test("an unavailable inspection: no model, no diagnostics, and its reason", async () => {
  const { result } = await run(inspection({ available: false, reason: "model-inspection-unsupported", lang: "L0002", kind: null, revision: null, digest: null, model: null }));
  assert.equal(result.data.model.available, false);
  assert.equal(result.data.model.reason, "model-inspection-unsupported");
  assert.equal(result.data.model.modelJson, null);
  assert.equal(result.data.model.diagnosticsJson, "[]");
});

test("a failed request is a GraphQL error with its public fields, never diagnostics", async () => {
  const refused = new DataRequestError({ message: "Language server refused the call (401, bad-token)", status: 401, reason: "bad-token", category: "authentication", recovery: { action: "reauthenticate", operation: null } as any });
  const { result } = await run(refused);
  assert.equal(result.data, null);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].message, "Language server refused the call (401, bad-token)");
  const ext = result.errors[0].toJSON().extensions;
  assert.equal(ext.reason, "bad-token");
  assert.equal(ext.category, "authentication");
  assert.equal(ext.status, 401);
});

test("the client parse: diagnostics under that name only, normalized again; an unparseable model throws", () => {
  const parsed = parseModelInspection({
    available: true, reason: null, lang: "L0184", taskId: "t1", stage: 0, stageCount: 1, kind: "value", revision: "r1", digest: "d1",
    modelJson: "{\"v\":1}", diagnosticsJson: JSON.stringify([{ message: "w", from: 0, to: 1, severity: "warning" }, null]),
  });
  assert.deepEqual(parsed.model, { v: 1 });
  assert.deepEqual(parsed.diagnostics, [{ message: "w", from: 0, to: 1, severity: "warning" }]);
  assert.ok(!("errors" in parsed) && !("modelJson" in parsed) && !("diagnosticsJson" in parsed));
  assert.throws(() => parseModelInspection({ ...parsed, modelJson: "{oops", diagnosticsJson: "[]" } as any));
});

test("[U3] blocking diagnostics reach the editor's compile errors and the positioned Code marks", async () => {
  const { result } = await run(inspection({ kind: null, digest: null, model: null, errors: BLOCKING }));
  // The fetcher's path: the GraphQL answer, parsed.
  const fetchModel = async () => parseModelInspection(result.data.model);
  const changes: any[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } },
      React.createElement(ModelPanel, { id: "t1", user: { uid: "u" }, fetchModel, onModelChange: (c: any) => changes.push(c) })));
  });
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  // ModelPanel lists them.
  assert.match(container.querySelector("[data-model-diagnostics]")?.textContent ?? "", /\[3–7\] unknown word/);
  // The editor's compile errors, from ModelPanel's change.
  const compileErrors = editorCompileErrors({ taskId: "t1", audience: "u", inspection: changes.at(-1), fallbackData: undefined });
  assert.ok(compileErrors);
  // The Code tab reads { errors: compileErrors } and marks the positioned ones.
  const marks = diagnosticsOf({ errors: compileErrors }.errors).filter(isPositioned);
  assert.deepEqual(marks.map(d => [d.message, d.from, d.to]), [["unknown word", 3, 7]]);
  await act(async () => root.unmount());
});

test("the editor's compile errors: from the model when it has one, from /data when it has none", () => {
  const change = (identity: any, diagnostics: any[] = []) => ({ model: null, diagnostics, identity: { audience: "u", taskId: "t1", stage: 0, lang: null, kind: null, revision: null, digest: null, ...identity } });
  // Nothing about this chain yet: keep what there is.
  assert.equal(editorCompileErrors({ taskId: "t1", audience: "u", inspection: null, fallbackData: undefined }), undefined);
  assert.equal(editorCompileErrors({ taskId: "t2", audience: "u", inspection: change({ available: true }, BLOCKING), fallbackData: undefined }), undefined);
  // Read for another audience, or with no one signed in: none of it applies.
  assert.equal(editorCompileErrors({ taskId: "t1", audience: "other", inspection: change({ available: true }, BLOCKING), fallbackData: undefined }), undefined);
  assert.equal(editorCompileErrors({ taskId: "t1", audience: null, inspection: change({ available: true }, BLOCKING), fallbackData: undefined }), undefined);
  // A model with none, or with some.
  assert.equal(editorCompileErrors({ taskId: "t1", audience: "u", inspection: change({ available: true }), fallbackData: { errors: BLOCKING } }), null);
  assert.equal(editorCompileErrors({ taskId: "t1", audience: "u", inspection: change({ available: true }, BLOCKING), fallbackData: undefined })?.length, 2);
  // No model to inspect: the Code marks still come, from /data.
  const unavailable = change({ available: false });
  assert.equal(editorCompileErrors({ taskId: "t1", audience: "u", inspection: unavailable, fallbackData: undefined }), undefined);
  const marks = editorCompileErrors({ taskId: "t1", audience: "u", inspection: unavailable, fallbackData: { data: null, errors: BLOCKING } });
  assert.deepEqual(marks?.filter(isPositioned).map(d => d.message), ["unknown word"]);
  assert.deepEqual(editorCompileErrors({ taskId: "t1", audience: "u", inspection: unavailable, fallbackData: { usageLimitReached: true } }), [USAGE_LIMIT_DIAGNOSTIC]);
  assert.equal(editorCompileErrors({ taskId: "t1", audience: "u", inspection: unavailable, fallbackData: { data: { ok: 1 } } }), null);
});

test("the editor tab: a saved Data opens Model; anything unknown opens Help", () => {
  assert.equal(normalizeEditorTab("Data"), "Model");
  for (const t of ["Help", "Code", "Model", "Spec"]) assert.equal(normalizeEditorTab(t), t);
  for (const t of [undefined, null, "", "Nope", 3]) assert.equal(normalizeEditorTab(t), "Help");
});
