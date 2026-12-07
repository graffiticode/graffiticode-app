import { test } from "node:test";
import assert from "node:assert/strict";
import { withCompiledData } from "../src/lib/spec-generation-service.js";

const SRC = "author-embed …..";
const BAR_CHART = "24f76ba0-24af-4be4-aacf-c31c6efd33e3";

test("a dialect that derives nothing gets a byte-identical prompt", () => {
  assert.equal(withCompiledData(SRC, { title: "x" }), SRC);
  assert.equal(withCompiledData(SRC, undefined), SRC);
});

test("the paths block is unchanged", () => {
  const out = withCompiledData(SRC, { paths: { a: "config.a" } });
  assert.equal(out, `${SRC}\n\n<COMPILED_PATHS>\nThe compiler resolved each config key this design sets to its exact destination path. These are authoritative — reproduce them verbatim and never derive a path from a property name.\n${JSON.stringify({ a: "config.a" }, null, 2)}\n`);
});

// The reproduction: allow-templates [BAR-CHART] compiled, but its reference never reached the prompt.
test("the resolved picker, with its template references, reaches the prompt", () => {
  const compiled = {
    complete: true,
    warnings: [],
    paths: { "question-type-groups": "config.dependencies.question_editor_api.init_options.question_type_groups" },
    group_defaults: false,
    question_type_groups: [{ reference: "chart", name: "Charts", template_references: [BAR_CHART] }],
    picker_templates: [{ reference: BAR_CHART, name: "Bar chart", type: "simplechart", group: "chart" }],
  };
  const out = withCompiledData(SRC, compiled);
  assert.match(out, /<COMPILED_PICKER>/);
  assert.ok(out.includes(BAR_CHART));
  assert.ok(out.includes('"group_defaults": false'));
  assert.ok(out.includes("Bar chart"));
  assert.doesNotMatch(out, /<COMPILED_HOLES>/);
});

test("an incomplete design carries its holes, and no picker it did not emit", () => {
  const hole = "The question-picker restriction is unsatisfiable: …";
  const out = withCompiledData(SRC, { complete: false, warnings: [hole], paths: {} });
  assert.match(out, /<COMPILED_HOLES>/);
  assert.ok(out.includes(hole));
  assert.doesNotMatch(out, /<COMPILED_PICKER>/);
});

test("warnings of a complete design are not presented as holes", () => {
  assert.equal(withCompiledData(SRC, { complete: true, warnings: ["No item bank specified"] }), SRC);
});

test("a directive that reads compiled blocks needs compiled data", async () => {
  const { directiveNeedsCompiledData, SpecDataUnavailableError } = await import("../src/lib/spec-generation-service.js");
  assert.equal(directiveNeedsCompiledData("Copy from the `<COMPILED_PICKER>` block."), true);
  assert.equal(directiveNeedsCompiledData("Describe the content."), false);
  assert.equal(directiveNeedsCompiledData(null), false);
  const err = new SpecDataUnavailableError("0177", "t1");
  assert.equal(err.retryable, true);
  assert.equal(err.code, "SPEC_DATA_UNAVAILABLE");
  assert.match(err.message, /retry get_spec/);
});

// --- generateSpec / getSpec with mocked dependencies: a failed or missing compile must stop
// generation before the model call, and nothing may be cached. ---
import { generateSpec, SPEC_DEPS, SpecCompileFailedError, SpecDataUnavailableError as Unavailable, compiledFailure } from "../src/lib/spec-generation-service.js";
import { getSpec, GET_SPEC_DEPS } from "../src/spec.js";
import { normalizeDataResponse } from "../src/lib/api.js";

const DIRECTIVE = "Copy from the `<COMPILED_PICKER>` block.";
// The two failed-compile bodies the gateway sends: no data, and data with schema-validation errors.
const ENVELOPE = { data: null, errors: [{ message: "Error: stage 0's compiler didn't answer", code: "compile-response-lost" }] };
const WITH_DATA = { data: { complete: true, warnings: [], paths: {} }, errors: [{ message: "data does not match the language's schema", code: "schema-validation" }] };
const GOOD = (data: any) => ({ data });

// `body` is the compile's `{ data, errors }` (a /data-style envelope, normalized as before); the
// mock answers GET /model with it as the model and its diagnostics. `null` is a request that
// failed outright. `identity` overrides the inspection's other fields.
// A value model comes back as the language wraps it, `{ kind: "value", value }` (as L0177's
// does), so every derived-block test reads through that wrapper; /model answers model:null for a
// compile with blocking diagnostics. A plan is passed as given.
const inspectionOf = (body: any, identity: any = {}) => {
  const { data, errors } = normalizeDataResponse(body);
  const base: any = { available: true, lang: "0177", taskId: "t1", stage: 0, stageCount: 1, kind: "value", revision: "r1", digest: "d1", ...identity };
  const blocked = data === null && errors.length > 0;
  const model = "model" in identity ? identity.model : base.kind === "value" && !blocked ? { kind: "value", value: data } : data;
  return { ...base, model, errors };
};
function mocked(body: any, identity: any = {}) {
  const calls = { model: 0, inspect: 0, task: 0 };
  const deps: typeof SPEC_DEPS = {
    ...SPEC_DEPS,
    getApiTask: (async () => { calls.task++; return { lang: "0177", code: {} }; }) as any,
    getApiModel: (async () => {
      calls.inspect++;
      if (body === null) throw new Error("request failed");
      return inspectionOf(body, identity);
    }) as any,
    getLanguageLexicon: (async () => ({})) as any,
    getLanguageHints: (async () => ({})) as any,
    readDialectInstructions: (async () => "instructions") as any,
    getLanguageSpecDirective: (async () => DIRECTIVE) as any,
    callClaudeForSpec: (async () => { calls.model++; return { content: "an unrestricted recipe" }; }) as any,
    anthropicCredentialsConfigured: (() => true) as any,
  };
  return { deps, calls };
}

test("normalization keeps the envelope's errors, whether or not data came back", () => {
  assert.deepEqual(normalizeDataResponse(ENVELOPE), { data: null, errors: ENVELOPE.errors });
  assert.deepEqual(normalizeDataResponse(WITH_DATA), { data: WITH_DATA.data, errors: WITH_DATA.errors });
  assert.deepEqual(normalizeDataResponse({ data: { a: 1 } }), { data: { a: 1 }, errors: [] });
  // A body that is not an envelope is the data itself.
  assert.deepEqual(normalizeDataResponse({ group_defaults: false }), { data: { group_defaults: false }, errors: [] });
  assert.deepEqual(normalizeDataResponse(null), { data: null, errors: [] });
});

test("a failed compile is recognised, with its diagnostics", () => {
  assert.deepEqual(compiledFailure(normalizeDataResponse(ENVELOPE)), ENVELOPE.errors);
  assert.deepEqual(compiledFailure(normalizeDataResponse(WITH_DATA)), WITH_DATA.errors);
  assert.deepEqual(compiledFailure(normalizeDataResponse({ data: null })), ["the compile returned no data"]);
  assert.equal(compiledFailure(normalizeDataResponse(GOOD({ group_defaults: false }))), null);
});

for (const [label, body] of [["no data", ENVELOPE], ["data with schema-validation errors", WITH_DATA]] as const) {
  test(`generateSpec rejects a failed compile (${label}) before calling the model`, async () => {
    const { deps, calls } = mocked(body);
    await assert.rejects(generateSpec({ auth: {}, taskId: "t1" }, deps), (err: any) => {
      assert.ok(err instanceof SpecCompileFailedError);
      assert.equal(err.code, "SPEC_COMPILE_FAILED");
      assert.deepEqual(err.diagnostics, body.errors);
      assert.ok(err.message.includes(body.errors[0].message));
      return true;
    });
    assert.equal(calls.model, 0);
  });
}

test("generateSpec rejects missing compiled data before calling the model", async () => {
  const { deps, calls } = mocked(null);
  await assert.rejects(generateSpec({ auth: {}, taskId: "t1" }, deps), (err: any) => err instanceof Unavailable && err.retryable === true);
  assert.equal(calls.model, 0);
});

test("generateSpec proceeds with a good compile, and the picker reaches the model", async () => {
  const compiled = { complete: true, warnings: [], group_defaults: false, question_type_groups: [{ reference: "chart", name: "Charts", template_references: [BAR_CHART] }] };
  const { deps, calls } = mocked(GOOD(compiled));
  let user = "";
  deps.callClaudeForSpec = (async (args: any) => { calls.model++; user = args.user; return { content: "recipe" }; }) as any;
  const out = await generateSpec({ auth: {}, taskId: "t1" }, deps);
  assert.equal(out.spec, "recipe");
  assert.equal(calls.model, 1);
  assert.ok(user.includes(BAR_CHART));
});

for (const [label, compiled] of [["failed compile with no data", ENVELOPE], ["failed compile with data", WITH_DATA], ["failed request", null]] as const) {
  test(`getSpec neither generates nor caches on a ${label}`, async () => {
    const { deps, calls } = mocked(compiled);
    let cached = 0;
    await assert.rejects(getSpec({ auth: {}, id: "item-1" }, {
      ...GET_SPEC_DEPS,
      getItem: (async () => ({ taskId: "t1" })) as any,
      getApiModel: deps.getApiModel,
      generateSpec: ((args: any) => generateSpec(args, deps)) as any,
      cacheSpec: (async () => { cached++; }) as any,
    }));
    assert.equal(calls.model, 0);
    assert.equal(cached, 0);
  });
}

// Error handling 3d: blocking diagnostics stop a spec for every dialect; warnings, incomplete
// designs and (where the dialect permits it) null data don't.
test("a dialect whose directive reads no compiled blocks is refused a spec of a failed compile", async () => {
  for (const body of [ENVELOPE, WITH_DATA]) {
    const { deps, calls } = mocked(body);
    deps.getLanguageSpecDirective = (async () => "Describe the content.") as any;
    await assert.rejects(generateSpec({ auth: {}, taskId: "t1" }, deps), (err: any) => err instanceof SpecCompileFailedError && err.code === "SPEC_COMPILE_FAILED");
    assert.equal(calls.model, 0);
  }
});

test("a dialect whose directive reads no compiled blocks still gets a spec of a successful null model", async () => {
  const { deps, calls } = mocked({ data: null });
  deps.getLanguageSpecDirective = (async () => "Describe the content.") as any;
  const out = await generateSpec({ auth: {}, taskId: "t1" }, deps);
  assert.equal(calls.model, 1);
  assert.equal(out.spec, "an unrestricted recipe");
});

// Spec from the model (plan PR D): with no model there is nothing to check the source against,
// so a failed model request is refused, retryably, for every dialect.
test("a failed model request is refused for every dialect, before the model call", async () => {
  for (const directive of [DIRECTIVE, "Describe the content."]) {
    const { deps, calls } = mocked(null);
    deps.getLanguageSpecDirective = (async () => directive) as any;
    await assert.rejects(generateSpec({ auth: {}, taskId: "t1" }, deps), (err: any) => err instanceof Unavailable && err.retryable === true);
    assert.equal(calls.model, 0);
  }
});

test("warnings don't block, for either kind of dialect, and their data reaches the model", async () => {
  const warned = { data: { complete: true, warnings: [], group_defaults: false }, errors: [{ message: "this layout is deprecated", from: 0, to: 4, severity: "warning" }, { message: "a note", severity: "info" }] };
  for (const directive of [DIRECTIVE, "Describe the content."]) {
    const { deps, calls } = mocked(warned);
    deps.getLanguageSpecDirective = (async () => directive) as any;
    let user = "";
    deps.callClaudeForSpec = (async (args: any) => { calls.model++; user = args.user; return { content: "recipe" }; }) as any;
    await generateSpec({ auth: {}, taskId: "t1" }, deps);
    assert.equal(calls.model, 1, directive);
    if (directive === DIRECTIVE) assert.ok(user.includes("group_defaults"));
  }
  // A warning beside a blocking diagnostic: the blocking one decides, and only it is reported.
  const mixed = { data: null, errors: [warned.errors[0], { message: "Undefined reference 'foo'.", from: 0, to: 3 }] };
  assert.deepEqual(compiledFailure(normalizeDataResponse(mixed)), [mixed.errors[1]]);
});

test("an incomplete design is not a failed compile: its holes reach the model", async () => {
  const incomplete = { data: { complete: false, warnings: [{ message: "no item reference yet", hole: true }] } };
  for (const directive of [DIRECTIVE, "Describe the content."]) {
    const { deps, calls } = mocked(incomplete);
    deps.getLanguageSpecDirective = (async () => directive) as any;
    let user = "";
    deps.callClaudeForSpec = (async (args: any) => { calls.model++; user = args.user; return { content: "recipe" }; }) as any;
    await generateSpec({ auth: {}, taskId: "t1" }, deps);
    assert.equal(calls.model, 1);
    assert.ok(user.includes("<COMPILED_HOLES>") && user.includes("no item reference yet"));
  }
});

// Review of #153: an entry cached under the old rules (version 3: a spec for a program that
// didn't compile, in a dialect whose directive reads no compiled blocks) is a miss, so the gate
// runs and nothing is served or re-cached. An entry under the current version is still a hit.
test("a spec cached before the compile gate isn't served for a failed program", async () => {
  const { SPEC_CACHE_VERSION, specModelFor } = await import("../src/lib/spec-generation-service.js");
  assert.equal(SPEC_CACHE_VERSION, 5);
  const cachedAt = (version: number) => ({ text: "a spec of a program that doesn't compile", taskId: "t1", lang: "0177", model: specModelFor("0177"), version, modelDigest: "d1", modelRevision: "r1", modelStage: 0, coverage: { checked: 0, missing: [] } });
  const run = async (version: number) => {
    const { deps, calls } = mocked(ENVELOPE);
    deps.getLanguageSpecDirective = (async () => "Describe the content.") as any;
    let cached = 0;
    const out = getSpec({ auth: {}, id: "item-1" }, {
      ...GET_SPEC_DEPS,
      getItem: (async () => ({ taskId: "t1", spec: cachedAt(version) })) as any,
      getApiModel: deps.getApiModel,
      generateSpec: ((args: any) => generateSpec(args, deps)) as any,
      cacheSpec: (async () => { cached++; }) as any,
    });
    return { out, calls, cachedWrites: () => cached };
  };
  const old = await run(3);
  await assert.rejects(old.out, (err: any) => err instanceof SpecCompileFailedError);
  assert.equal(old.calls.model, 0);
  assert.equal(old.cachedWrites(), 0);
  // A current entry is still served from the cache, without compiling.
  const current = await run(SPEC_CACHE_VERSION);
  assert.equal((await current.out).spec, "a spec of a program that doesn't compile");
  assert.equal(current.calls.model, 0);
});


// Error handling follow-up: getSpec's refusals are typed, so GraphQL carries their extensions
// and openapi and MCP map them without reading the message. The messages are unchanged.
test("getSpec's refusals carry typed extensions with their usual messages", async () => {
  const deps = (item: any) => ({ ...GET_SPEC_DEPS, getItem: (async () => item) as any, getApiModel: (async () => { throw new Error("not read"); }) as any });
  await assert.rejects(getSpec({ auth: {}, id: "gone" }, deps(null)), (err: any) =>
    err.message === "Item not found: gone" && err.extensions?.code === "not_found" && err.extensions?.version === 1);
  await assert.rejects(getSpec({ auth: {}, id: "empty" }, deps({})), (err: any) =>
    err.message === "Item empty has no compiled task yet" && err.extensions?.code === "conflict" && err.extensions?.conflictReason === "not_ready");
  const unavailable = new Unavailable("0177", "t1");
  assert.deepEqual([unavailable.extensions.code, unavailable.extensions.category, (unavailable.extensions.recovery as any).action], ["unavailable", "unavailable", "retry-same-key"]);
  const failed = new SpecCompileFailedError("0177", "t1", ["boom"]);
  assert.deepEqual([failed.extensions.code, failed.extensions.category, (failed.extensions.recovery as any).action], ["spec_compile_failed", "malformed", "edit-source"]);
});


// --- Spec from the model (plan PR D) ---
import { withModel, MODEL_BLOCK_LIMIT, SpecUnavailableError, SPEC_CACHE_VERSION as VERSION, specModelFor as llmFor } from "../src/lib/spec-generation-service.js";
import { isSpecCacheHit } from "../src/spec.js";

test("the model reaches the prompt as a <MODEL kind=…> block, and the directive forbids resolving a plan", async () => {
  const plan = { steps: [{ fetch: "https://example.org/sales.csv" }, { where: ["status", "EQUALS", "paid"] }] };
  const { deps } = mocked({ data: plan }, { kind: "plan", lang: "0185" });
  deps.getLanguageSpecDirective = (async () => null) as any;
  let user = "", system = "";
  deps.callClaudeForSpec = (async (args: any) => { user = args.user; system = args.system; return { content: "spec" }; }) as any;
  const out = await generateSpec({ auth: {}, taskId: "t1" }, deps);
  assert.match(user, /<MODEL kind="plan">/);
  assert.ok(user.includes("https://example.org/sales.csv"));
  assert.match(system, /never resolve them/);
  assert.match(system, /never state that a request or effect has run or\s+succeeded/);
  assert.equal(out.inspection.kind, "plan");
});

test("a model block is capped, and says so", () => {
  const big = { rows: "x".repeat(MODEL_BLOCK_LIMIT * 2) };
  const out = withModel("SRC", { kind: "plan", model: big });
  assert.ok(out.length < MODEL_BLOCK_LIMIT + 400);
  assert.match(out, /truncated: the first 24000 of \d+ characters/);
  assert.equal(withModel("SRC", { kind: "value", model: null }), "SRC");
});

// [S2] A compile-only language: no model, so no spec, cached or generated, even when the source
// would parse; MCP and openapi read the typed reason, not an error.
test("a language without model inspection gets no spec: refused, nothing generated or cached", async () => {
  const unsupported = { available: false, reason: "model-inspection-unsupported", lang: "0002", taskId: "t1", stage: 0, stageCount: 1, kind: null, revision: null, digest: null, model: null, errors: [] };
  const calls = { model: 0, cached: 0, task: 0 };
  const spec = { text: "an old spec", taskId: "t1", lang: "0002", model: llmFor("0002"), version: VERSION, coverage: { checked: 0, missing: [] } };
  await assert.rejects(getSpec({ auth: {}, id: "item-1" }, {
    ...GET_SPEC_DEPS,
    getItem: (async () => ({ taskId: "t1", lang: "0002", spec })) as any,
    getApiModel: (async () => unsupported) as any,
    generateSpec: (async () => { calls.model++; return {} as any; }) as any,
    cacheSpec: (async () => { calls.cached++; }) as any,
  }), (err: any) => {
    assert.ok(err instanceof SpecUnavailableError);
    assert.match(err.message, /^Spec isn't available for this language yet \(L0002\): model-inspection-unsupported\.$/);
    assert.deepEqual([err.extensions.code, err.extensions.reason, err.extensions.category, (err.extensions.recovery as any).action], ["spec_unavailable", "model-inspection-unsupported", "unavailable", "none"]);
    return true;
  });
  assert.deepEqual(calls, { model: 0, cached: 0, task: 0 });
  // generateSpec on its own refuses it too, before any text generation.
  const { deps, calls: own } = mocked({ data: { a: 1 } }, unsupported);
  await assert.rejects(generateSpec({ auth: {}, taskId: "t1" }, deps), (err: any) => err instanceof SpecUnavailableError);
  assert.equal(own.model, 0);
});

test("the cache follows the compiler model: a runtime-only change hits, a digest or revision change misses", async () => {
  const entry = { text: "cached spec", taskId: "t1", lang: "0185", model: llmFor("0185"), version: VERSION, modelDigest: "d1", modelRevision: "r1", modelStage: 0, coverage: { checked: 0, missing: [] } };
  assert.equal(isSpecCacheHit(entry, "t1", { digest: "d1", revision: "r1", stage: 0 }), true);
  assert.equal(isSpecCacheHit(entry, "t1", { digest: "d2", revision: "r1", stage: 0 }), false);
  assert.equal(isSpecCacheHit(entry, "t1", { digest: "d1", revision: "r2", stage: 0 }), false);
  assert.equal(isSpecCacheHit(entry, "t1", { digest: null, revision: null, stage: 0 }), false);
  // An entry from before the model identity (version 4) is a miss.
  assert.equal(isSpecCacheHit({ ...entry, version: 4, modelDigest: undefined }, "t1", { digest: "d1", revision: "r1", stage: 0 }), false);

  const run = async (identity: any) => {
    const { deps, calls } = mocked({ data: { rows: [] } }, { ...identity, kind: "plan", lang: "0185" });
    deps.getLanguageSpecDirective = (async () => null) as any;
    const written: any[] = [];
    const out = await getSpec({ auth: {}, id: "item-1" }, {
      ...GET_SPEC_DEPS,
      getItem: (async () => ({ taskId: "t1", lang: "0185", spec: entry })) as any,
      getApiModel: deps.getApiModel,
      generateSpec: ((args: any) => generateSpec(args, deps)) as any,
      cacheSpec: (async (args: any) => { written.push(args); }) as any,
    });
    return { out, calls, written };
  };
  // An L0185 data refresh moves /data, never the model: served from the cache.
  const refreshed = await run({ digest: "d1", revision: "r1" });
  assert.equal(refreshed.out.spec, "cached spec");
  assert.deepEqual([refreshed.calls.model, refreshed.calls.inspect, refreshed.written.length], [0, 1, 0]);
  // A new compiler revision: regenerated, from one model read, and cached under the new identity.
  const released = await run({ digest: "d1", revision: "r2" });
  assert.equal(released.out.spec, "an unrestricted recipe");
  assert.deepEqual([released.calls.model, released.calls.inspect], [1, 1]);
  assert.deepEqual([released.written[0].inspection.digest, released.written[0].inspection.revision, released.written[0].inspection.stage], ["d1", "r2", 0]);
  // A changed model under the same revision: regenerated too.
  const changed = await run({ digest: "d2", revision: "r1" });
  assert.equal(changed.calls.model, 1);
});

test("a blocking model diagnostic maps to SpecCompileFailedError, a failed read to SpecDataUnavailableError, in getSpec", async () => {
  for (const [body, type] of [[ENVELOPE, SpecCompileFailedError], [null, Unavailable]] as const) {
    const { deps, calls } = mocked(body);
    await assert.rejects(getSpec({ auth: {}, id: "item-1" }, {
      ...GET_SPEC_DEPS,
      getItem: (async () => ({ taskId: "t1", lang: "0177" })) as any,
      getApiModel: deps.getApiModel,
      generateSpec: ((args: any) => generateSpec(args, deps)) as any,
      cacheSpec: (async () => { throw new Error("must not cache"); }) as any,
    }), (err: any) => err instanceof type);
    assert.equal(calls.model, 0);
  }
});


// Review of #183: the real L0177 model shape, and model-read refusals that keep their type.
import { derivedOf } from "../src/lib/spec-generation-service.js";
import { dataRequestErrorOf, DataRequestError } from "../src/lib/task-api.js";

test("L0177's derived blocks are read from the model's value, and <MODEL> keeps the whole model", async () => {
  const value = {
    mode: "item_edit", complete: true, warnings: [],
    paths: { "question-type-groups": "config.dependencies.question_editor_api.init_options.question_type_groups" },
    group_defaults: false,
    question_type_groups: [{ reference: "chart", name: "Charts", template_references: [BAR_CHART] }],
    picker_templates: [{ reference: BAR_CHART, name: "Bar chart", type: "simplechart", group: "chart" }],
  };
  const real = { kind: "value", value };
  assert.equal(derivedOf(real), value);
  assert.deepEqual(derivedOf({ steps: [] }), { steps: [] });
  assert.equal(derivedOf(null), null);
  const { deps } = mocked(GOOD(value), { model: real });
  let user = "";
  deps.callClaudeForSpec = (async (args: any) => { user = args.user; return { content: "recipe" }; }) as any;
  await generateSpec({ auth: {}, taskId: "t1" }, deps);
  assert.match(user, /<COMPILED_PATHS>/);
  assert.match(user, /<COMPILED_PICKER>/);
  assert.ok(user.slice(user.indexOf("<COMPILED_PICKER>"), user.indexOf("<MODEL")).includes(BAR_CHART));
  assert.match(user, /<MODEL kind="value">\n\{\n {2}"kind": "value",\n {2}"value": \{/);
  // Holes, through the wrapper too.
  const holes = mocked(GOOD({ complete: false, warnings: ["no domain"] }), {});
  let holed = "";
  holes.deps.callClaudeForSpec = (async (args: any) => { holed = args.user; return { content: "r" }; }) as any;
  await generateSpec({ auth: {}, taskId: "t1" }, holes.deps);
  assert.ok(holed.includes("<COMPILED_HOLES>") && holed.includes("no domain"));
});

const refusing = (error: unknown) => ({
  ...GET_SPEC_DEPS,
  getItem: (async () => ({ taskId: "t1", lang: "0177" })) as any,
  getApiModel: (async () => { throw error; }) as any,
  generateSpec: (async () => { throw new Error("must not generate"); }) as any,
  cacheSpec: (async () => { throw new Error("must not cache"); }) as any,
});

test("a refused model read keeps the api's reason, category and recovery", async () => {
  const badToken = dataRequestErrorOf({ status: 401, body: { error: { message: "bad token", reason: "bad-token", category: "authentication" } } });
  await assert.rejects(getSpec({ auth: {}, id: "item-1" }, refusing(badToken)), (err: any) => {
    assert.equal(err, badToken);
    assert.deepEqual([err.extensions.code, err.extensions.reason, err.extensions.category, (err.extensions.recovery as any).action, err.extensions.status],
      ["data_request_failed", "bad-token", "authentication", "reauthenticate", 401]);
    return true;
  });
  const forbidden = dataRequestErrorOf({ status: 403, body: { error: { message: "not yours" } } });
  await assert.rejects(getSpec({ auth: {}, id: "item-1" }, refusing(forbidden)), (err: any) =>
    err === forbidden && err.extensions.category === "permission" && (err.extensions.recovery as any).action === "none");
});

test("only a transport failure becomes a retryable SpecDataUnavailableError", async () => {
  for (const failure of [dataRequestErrorOf({ status: 0, body: null }), dataRequestErrorOf({ status: 200, body: null, bodyLost: true }), dataRequestErrorOf({ status: 503, body: null }), new Error("socket hang up")]) {
    await assert.rejects(getSpec({ auth: {}, id: "item-1" }, refusing(failure)), (err: any) => {
      assert.ok(err instanceof Unavailable, String(failure));
      assert.ok(!(err instanceof DataRequestError));
      assert.deepEqual([err.extensions.category, (err.extensions.recovery as any).action], ["unavailable", "retry-same-key"]);
      return true;
    });
  }
});


// Local validation of #183: L0177's model is a plan (it reads its input), so it carries no paths,
// picker or holes. A directive that needs them is refused rather than handed a plan.
test("a directive that reads compiled blocks is refused a plan model, never given an unrestricted recipe", async () => {
  const plan = { lang: "0177", kind: "plan", digest: "d1", program: { root: 1 } };
  const { deps, calls } = mocked(GOOD({}), { kind: "plan", model: plan });
  await assert.rejects(generateSpec({ auth: {}, taskId: "t1" }, deps), (err: any) =>
    err instanceof SpecUnavailableError && err.reason === "model-lacks-derived-data" && err.extensions.reason === "model-lacks-derived-data");
  assert.equal(calls.model, 0);
  // A dialect that reads no compiled blocks is written from a plan as before.
  const content = mocked(GOOD({}), { kind: "plan", model: plan });
  content.deps.getLanguageSpecDirective = (async () => null) as any;
  assert.equal((await generateSpec({ auth: {}, taskId: "t1" }, content.deps)).spec, "an unrestricted recipe");
});
