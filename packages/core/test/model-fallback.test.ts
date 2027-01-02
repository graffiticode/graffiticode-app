import { test } from "node:test";
import assert from "node:assert/strict";
import { MODEL_PRIORITY, evaluatedLanguageIds } from "../src/lib/model-priority.js";
import { modelForProvider, resolveGenerationRoute } from "../src/lib/llm-models.js";
import { generateCodeWithContinuation } from "../src/lib/llm-generation-service.js";

const ENV = ["CODEGEN_PROVIDER", "CODEGEN_PRIMARY_PROVIDER", "CODEGEN_DEFAULT_PRIORITY", "CODEGEN_FALLBACK_ENABLED"];
const cleanRouteEnv = (t: { after: (fn: () => void) => void }) => {
  const saved = ENV.map(key => [key, process.env[key]] as const);
  for (const key of ENV) delete process.env[key];
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
};

test("L0189 retains sol then terra as distinct attempts", t => {
  cleanRouteEnv(t);
  const route = resolveGenerationRoute({ lang: "0189" });
  assert.deepEqual(route.providers, ["openai"]);
  assert.deepEqual(route.attempts?.map(x => modelForProvider(x.provider, x.tier)), ["gpt-5.6-sol", "gpt-5.6-terra"]);
});

test("other language routes retain the existing family-based shape", t => {
  cleanRouteEnv(t);
  for (const lang of evaluatedLanguageIds().filter(x => x !== "0189")) {
    assert.equal(resolveGenerationRoute({ lang }).attempts, undefined, lang);
  }
  const crossProvider = resolveGenerationRoute({ lang: "0180" });
  assert.deepEqual(crossProvider.providers, ["openai", "anthropic"]);
  assert.deepEqual(crossProvider.tierByProvider, { openai: "quality", anthropic: "quality" });
});

test("pins, operator overrides and fallback-disabled mode stay authoritative", t => {
  cleanRouteEnv(t);
  assert.equal(resolveGenerationRoute({ lang: "0189", model: "gpt-5.6-sol" }).attempts, undefined);
  process.env.CODEGEN_PROVIDER = "openai";
  assert.equal(resolveGenerationRoute({ lang: "0189" }).attempts, undefined);
  delete process.env.CODEGEN_PROVIDER;
  process.env.CODEGEN_FALLBACK_ENABLED = "false";
  assert.equal(resolveGenerationRoute({ lang: "0189" }).attempts?.length, 1);
});

test("mode overrides do not retry the same effective model twice", t => {
  cleanRouteEnv(t);
  const saved = MODEL_PRIORITY["0189"];
  t.after(() => { MODEL_PRIORITY["0189"] = saved; });
  MODEL_PRIORITY["0189"] = { order: ["openai+quality", "openai+balanced"], update: "fast" };
  const route = resolveGenerationRoute({ lang: "0189", mode: "update" });
  assert.equal(route.attempts, undefined);
  assert.equal(route.tier, "fast");
});

test("generation attempts the configured models and honors stop conditions without network", async t => {
  cleanRouteEnv(t);
  const oldKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "synthetic-routing-test";
  t.after(() => {
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = oldKey;
  });
  let calls: string[] = [];
  let scenario = "success";
  t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
    const url = typeof input === "string" ? input : input.url;
    assert.match(url, /^https:\/\/api\.openai\.com\/v1\/responses/);
    const request = JSON.parse(String(init?.body ?? await input.clone().text()));
    calls.push(request.model);
    const fail = scenario === "all-fail" || (scenario !== "success" && request.model === "gpt-5.6-sol");
    if (fail) {
      return new Response(JSON.stringify({ error: { message: "synthetic model unavailable", type: "server_error" } }),
        { status: scenario === "fatal" ? 400 : 503, headers: { "content-type": "application/json" } });
    }
    const events = [
      { type: "response.output_text.delta", delta: "```graffiticode\n1..\n```" },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 7, output_tokens: 3 } } },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const generate = (extra = {}) => generateCodeWithContinuation({
    prompt: "synthetic", lang: "0189", options: { lang: "0189", timeoutMs: 1000, ...extra },
  });
  let result = await generate();
  assert.deepEqual(calls, ["gpt-5.6-sol"]);
  assert.equal(result.model, "gpt-5.6-sol");
  assert.equal(result.tier, "quality");

  calls = []; scenario = "fallback";
  result = await generate();
  assert.deepEqual(calls, ["gpt-5.6-sol", "gpt-5.6-terra"]);
  assert.equal(result.model, "gpt-5.6-terra");
  assert.equal(result.tier, "balanced");
  assert.equal(result.attempts.length, 2);
  assert.equal(result.usage.outputTokens, 3);

  calls = []; scenario = "fatal";
  result = await generate();
  assert.deepEqual(calls, ["gpt-5.6-sol"]);
  assert.ok(result.error);

  calls = []; scenario = "all-fail";
  result = await generate({ model: "gpt-5.6-sol" });
  assert.deepEqual(calls, ["gpt-5.6-sol"]);
  assert.ok(result.error);

  calls = [];
  process.env.CODEGEN_FALLBACK_ENABLED = "false";
  result = await generate();
  assert.deepEqual(calls, ["gpt-5.6-sol"]);
  delete process.env.CODEGEN_FALLBACK_ENABLED;

  calls = [];
  result = await generate();
  assert.deepEqual(calls, ["gpt-5.6-sol", "gpt-5.6-terra"]);
  assert.ok(result.error);
  assert.equal(result.tier, "balanced");
});
