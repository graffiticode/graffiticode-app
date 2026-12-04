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

// `body` is a /data response body; the mock returns what getApiData does for it, through the
// same normalization (normalizeDataResponse). `null` is a request that failed outright.
function mocked(body: any) {
  const compiled = body === null ? null : normalizeDataResponse(body);
  const calls = { model: 0 };
  const deps: typeof SPEC_DEPS = {
    ...SPEC_DEPS,
    getApiTask: (async () => ({ lang: "0177", code: {} })) as any,
    getApiData: (async () => compiled) as any,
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

test("a dialect whose directive reads no compiled blocks still gets a spec without data: successful null, or a failed request", async () => {
  for (const body of [{ data: null }, null]) {
    const { deps, calls } = mocked(body);
    deps.getLanguageSpecDirective = (async () => "Describe the content.") as any;
    const out = await generateSpec({ auth: {}, taskId: "t1" }, deps);
    assert.equal(calls.model, 1);
    assert.equal(out.spec, "an unrestricted recipe");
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
  assert.equal(SPEC_CACHE_VERSION, 4);
  const cachedAt = (version: number) => ({ text: "a spec of a program that doesn't compile", taskId: "t1", lang: "0177", model: specModelFor("0177"), version, coverage: { checked: 0, missing: [] } });
  const run = async (version: number) => {
    const { deps, calls } = mocked(ENVELOPE);
    deps.getLanguageSpecDirective = (async () => "Describe the content.") as any;
    let cached = 0;
    const out = getSpec({ auth: {}, id: "item-1" }, {
      ...GET_SPEC_DEPS,
      getItem: (async () => ({ taskId: "t1", spec: cachedAt(version) })) as any,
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
  const deps = (item: any) => ({ ...GET_SPEC_DEPS, getItem: (async () => item) as any });
  await assert.rejects(getSpec({ auth: {}, id: "gone" }, deps(null)), (err: any) =>
    err.message === "Item not found: gone" && err.extensions?.code === "not_found" && err.extensions?.version === 1);
  await assert.rejects(getSpec({ auth: {}, id: "empty" }, deps({})), (err: any) =>
    err.message === "Item empty has no compiled task yet" && err.extensions?.code === "conflict" && err.extensions?.conflictReason === "not_ready");
  const unavailable = new Unavailable("0177", "t1");
  assert.deepEqual([unavailable.extensions.code, unavailable.extensions.category, (unavailable.extensions.recovery as any).action], ["unavailable", "unavailable", "retry-same-key"]);
  const failed = new SpecCompileFailedError("0177", "t1", ["boom"]);
  assert.deepEqual([failed.extensions.code, failed.extensions.category, (failed.extensions.recovery as any).action], ["spec_compile_failed", "malformed", "edit-source"]);
});
