// GET /model's reader (console Model tab, plan PR C): the whole inspection,
// diagnostics included, on a 200; a DataRequestError for a failed request.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configFromPublic, setCoreConfig } from "../src/config.js";
import { DataRequestError, getApiModel } from "../src/lib/task-api.js";

const API = "https://api.example.test";
const TOKEN = "synthetic-access-token-0123456789";
const realFetch = globalThis.fetch;

const withFetch = (impl: (url: string, init: RequestInit) => Promise<Response>) => {
  const base = configFromPublic({ hosts: { api: API, auth: "", console: "" }, auth: { firebase: { apiKey: "" } } } as any);
  setCoreConfig({ ...base, apiUrl: API });
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), init }); return impl(String(url), init); }) as typeof fetch;
  return calls;
};
afterEach(() => { globalThis.fetch = realFetch; setCoreConfig(null); });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const BLOCKING = { message: "unknown word", from: 3, to: 7, severity: "error" };

test("reads the whole inspection, with the token in a header and never the URL", async () => {
  const model = { kind: "plan", digest: "d1", steps: [] };
  const calls = withFetch(async () => json(200, { status: "success", data: {
    available: true, lang: "L0185", taskId: "t+u", stage: 1, stageCount: 2, kind: "plan", revision: "r1", digest: "d1", model, errors: [],
  } }));
  const got = await getApiModel({ authToken: TOKEN, id: "t+u", stage: 1 });
  assert.deepEqual(got, { available: true, lang: "L0185", taskId: "t+u", stage: 1, stageCount: 2, kind: "plan", revision: "r1", digest: "d1", model, errors: [] });
  assert.equal(calls[0].url, `${API}/model?id=t%2Bu&stage=1`);
  assert.equal((calls[0].init.headers as any).Authorization, TOKEN);
  assert.ok(!calls[0].url.includes(TOKEN));
});

test("keeps blocking diagnostics beside a null model: an answer, not a failure", async () => {
  withFetch(async () => json(200, { status: "success", data: {
    available: true, lang: "L0184", taskId: "t", stage: 0, stageCount: 1, kind: null, revision: "r2", digest: null, model: null, errors: [BLOCKING],
  } }));
  const got = await getApiModel({ authToken: TOKEN, id: "t" });
  assert.equal(got.model, null);
  assert.deepEqual(got.errors, [BLOCKING]);
});

test("an unavailable inspection is an answer, with its reason", async () => {
  withFetch(async () => json(200, { status: "success", data: {
    available: false, reason: "model-inspection-unsupported", lang: "L0002", taskId: "t", stage: 0, stageCount: 1,
    kind: null, revision: null, digest: null, model: null, errors: [],
  } }));
  const got = await getApiModel({ authToken: TOKEN, id: "t" });
  assert.equal(got.available, false);
  assert.equal(got.reason, "model-inspection-unsupported");
});

test("a refusal throws with the api's reason and category, never reading as diagnostics", async () => {
  withFetch(async () => json(401, { status: "error", error: { code: 401, message: "Language server refused the call (401, bad-token)", reason: "bad-token", category: "authentication" } }));
  await assert.rejects(getApiModel({ authToken: TOKEN, id: "t" }), (e: any) => {
    assert.ok(e instanceof DataRequestError);
    assert.equal(e.status, 401);
    assert.equal(e.extensions.reason, "bad-token");
    assert.equal(e.extensions.category, "authentication");
    return true;
  });
});

test("no answer, a lost body, or an unreadable 200 throws as unavailable", async () => {
  for (const impl of [
    async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); },
    async () => new Response("{not json", { status: 200 }),
    async () => json(200, { status: "success", data: { model: {} } }),
  ]) {
    withFetch(impl as any);
    await assert.rejects(getApiModel({ authToken: TOKEN, id: "t" }), (e: any) => e instanceof DataRequestError && e.extensions.category === "unavailable");
  }
});

// Review of #197 (1): a malformed diagnostic or model makes the answer
// malformed; it is never dropped, coerced, or read as no diagnostics.
test("a malformed diagnostic, model or identity field throws model-malformed, never an empty list", async () => {
  const good = { available: true, lang: "L0176", taskId: "t", stage: 0, stageCount: 1, kind: "plan", revision: "r1", digest: "d1", model: { lang: "0176", kind: "plan", digest: "d1", program: {} }, errors: [] };
  const bad: Array<Record<string, unknown>> = [
    { errors: null },
    { errors: "unknown word" },
    { errors: { message: "unknown word" } },
    { errors: [null] },
    { errors: ["unknown word"] },
    { errors: [{ from: 3, to: 7 }] },
    { errors: [{ message: 7 }] },
    { errors: [{ message: "x", severity: 2 }] },
    { errors: [BLOCKING, [BLOCKING]] },
    { model: [] },
    { model: "text" },
    { model: undefined },
    { kind: "graph" },
    { taskId: 7 },
    { taskId: "" },
    { lang: 176 },
    { digest: 1 },
    { revision: undefined },
  ];
  for (const over of bad) {
    withFetch(async () => json(200, { status: "success", data: { ...good, ...over } }));
    await assert.rejects(getApiModel({ authToken: TOKEN, id: "t" }), (e: any) => e instanceof DataRequestError
      && e.status === 502 && e.extensions.reason === "model-malformed" && e.extensions.category === "unavailable", JSON.stringify(over));
  }
  // The same answer, well formed, is read as it came.
  withFetch(async () => json(200, { status: "success", data: good }));
  assert.deepEqual(await getApiModel({ authToken: TOKEN, id: "t" }), good);
});
