// app#154: a failed read of an item's compiled data is reported, never read
// as no data. Through the real adapters: MCP's update_item on both backends
// (the console's GraphQL and core in-process, whose revise is shared), and
// the REST item routes, checked against openapi.yaml. A failure stops an
// update before any generation job or model call; legitimate empty data, no
// task, oversized data and a program's own diagnostics still let it proceed.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness, type DataResponder } from "./harness";
import { PROMPT } from "./helpers";

let h: Harness;
let api: any;
let tools: any;
let structured: any;
let rest: any;
let spec: any;
let ajv: any;
let deref: any;
before(async () => {
  h = await start();
  process.env.GRAFFITICODE_CONSOLE_URL = `${h.consoleOrigin}/api`;
  process.env.GRAFFITICODE_API_URL = h.backendOrigin;
  process.env.OPENAPI_PUBLIC_URL = "https://openapi.test/v1";
  api = await import("../../packages/mcp-server/src/api");
  tools = await import("../../packages/mcp-server/src/tools");
  structured = await import("../../packages/mcp-server/src/structured-error");
  rest = (await import("../../packages/openapi-server/src/app.ts")).createApp();
  spec = (await import("../../packages/openapi-server/src/spec.ts")).loadSpec();
  const v = await import("../../packages/openapi-server/src/validate.ts");
  ajv = v.createAjv();
  deref = v.deref;
});
after(async () => { await h?.stop(); });
beforeEach(async () => { await h.resetFirestore(); });

const user = { type: "firebase", token: userToken("alice"), source: "raw" } as const;
const ctx = { auth: user, clientKind: "baseline" };
const RETRY = { action: "retry-same-key", operation: null };
const failed = (category: string, recovery: unknown, reason?: string) =>
  ({ version: 1, code: "data_request_failed", ...(reason ? { reason } : {}), category, recovery });

async function both<T>(fn: () => Promise<T>): Promise<{ graphql: T; core: T }> {
  delete process.env.GRAFFITICODE_BACKEND;
  api.__resetCatalogForTest();
  const graphql = await fn();
  process.env.GRAFFITICODE_BACKEND = "core";
  api.__resetCatalogForTest();
  try {
    return { graphql, core: await fn() };
  } finally {
    delete process.env.GRAFFITICODE_BACKEND;
  }
}

async function readyItem() {
  h.setData(({ id }) => ({ status: 200, body: { status: "success", data: { compiled: true, id } } }));
  const c = await tools.handleToolCall(ctx, "create_item", { language: "L0175", description: PROMPT });
  await h.drainJobs();
  return c.item_id;
}

// An update_item whose data read answers with `data`: the error it gives (or
// null), and whether a generation job or a model call followed.
async function update(data: DataResponder) {
  const id = await readyItem();
  const before = await h.db.doc(`users/alice/items/${id}`).get();
  const [jobs, models] = [h.jobPayloads.length, h.llmRequests.length];
  h.setData(data);
  const error = await tools.handleToolCall(ctx, "update_item", { item_id: id, modification: "Make it shorter." })
    .then(() => null, (e: any) => ({ structured: e instanceof structured.StructuredToolError, message: e.message, publicError: e.publicError ?? null }));
  const after = await h.db.doc(`users/alice/items/${id}`).get();
  const started = h.jobPayloads.length > jobs || after.get("generation")?.id !== before.get("generation")?.id;
  const modelCalled = h.llmRequests.length > models;
  h.setData(({ id: taskId }) => ({ status: 200, body: { status: "success", data: { compiled: true, id: taskId } } }));
  await h.drainJobs();
  return { error, started, modelCalled };
}

const stops = async (data: DataResponder, publicError: unknown, message: RegExp) => {
  const outcome = await both(() => update(data));
  for (const [backend, r] of Object.entries(outcome)) {
    assert.ok(r.error, `${backend}: the update should have failed`);
    assert.equal(r.error.structured, true, `${backend}: ${JSON.stringify(r.error)}`);
    assert.match(r.error.message, message, backend);
    assert.deepEqual(r.error.publicError, publicError, backend);
    assert.equal(r.started, false, `${backend}: no generation job`);
    assert.equal(r.modelCalled, false, `${backend}: no model call`);
  }
  assert.deepEqual(outcome.core.error, outcome.graphql.error, "both backends report it identically");
};

const proceeds = async (data: DataResponder) => {
  const outcome = await both(() => update(data));
  for (const [backend, r] of Object.entries(outcome)) {
    assert.equal(r.error, null, `${backend}: ${JSON.stringify(r.error)}`);
    assert.equal(r.started, true, `${backend}: the generation starts`);
  }
};

test("an outage stops update_item before a job or a model call: unavailable, may be retried", async () => {
  await stops(() => ({ status: 503, body: { status: "error", error: { message: "down" } } }), failed("unavailable", RETRY), /The data service refused the request \(503\)|down/);
});

test("a refused data request stops it, with the api's fields when it sent them", async () => {
  await stops(() => ({ status: 401, body: { status: "error", error: { message: "expired" } } }), failed("authentication", { action: "reauthenticate", operation: null }), /expired/);
  await stops(() => ({ status: 403, body: { status: "error", error: { message: "no", reason: "not-granted", category: "permission", recovery: { action: "change-connection", operation: null } } } }),
    failed("permission", { action: "change-connection", operation: null }, "not-granted"), /no/);
});

test("an unreadable or cut-off answer stops it: unavailable, may be retried", async () => {
  await stops(() => ({ status: 200, body: null, raw: "<html>not json</html>" }), failed("unavailable", RETRY), /cut off/);
  await stops(() => ({ status: 200, body: null, cutAfter: '{"status":"success","data":{"compi' }), failed("unavailable", RETRY), /cut off/);
});

test("a compile the language refused or lost stops it", async () => {
  await stops(() => ({ status: 200, body: { status: "success", data: { errors: [{ message: "Error: permission denied", from: -1, to: -1, code: "not-granted", category: "permission" }], refused: true } } }),
    failed("permission", { action: "none", operation: null }, "not-granted"), /compile was refused/);
  await stops(() => ({ status: 200, body: { status: "success", data: { errors: [{ message: "lost", from: -1, to: -1 }], responseLost: true } } }),
    failed("unavailable", RETRY), /compile didn't answer/);
});

test("no answer within five seconds stops it, as a structured timeout", async () => {
  await stops(() => ({ status: 200, body: { status: "success", data: { compiled: true } }, delayMs: 6_000 }),
    failed("unavailable", RETRY), /didn't arrive within 5 seconds/);
});

test("null data, a program's own diagnostics, an error envelope and oversized data still let it proceed", async () => {
  await proceeds(() => ({ status: 200, body: { status: "success", data: null } }));
  await proceeds(() => ({ status: 200, body: { status: "success", data: { errors: [{ message: "Syntax error: unexpected token", from: 3, to: 7 }] } } }));
  await proceeds(() => ({ status: 200, body: { status: "success", data: { status: "error", error: { code: 404, message: "not found" } } } }));
  await proceeds(() => ({ status: 200, body: { status: "success", data: { big: "x".repeat(20_000) } } }));
});

// REST: a failed read is a problem, checked against the spec; null data is data.
async function call(path: string) {
  return rest.request(`http://x/v1${path}`, { headers: { Authorization: `Bearer ${userToken("alice")}` } });
}
async function conforms(res: Response, operationId: string) {
  const op = Object.values<any>(spec.paths).flatMap((i: any) => Object.values<any>(i)).find((o: any) => o?.operationId === operationId);
  const documented = op.responses[String(res.status)];
  assert.ok(documented, `${operationId}: ${res.status} is not documented (${await res.clone().text()})`);
  const content = deref(spec, documented).content;
  const type = (res.headers.get("content-type") ?? "").split(";")[0];
  assert.ok(content?.[type], `${operationId} ${res.status}: ${type} is not documented`);
  const body = JSON.parse(await res.text());
  const validate = ajv.compile(deref(spec, content[type].schema));
  assert.ok(validate(body), `${operationId} ${res.status}: ${JSON.stringify(validate.errors)}`);
  return body;
}

test("REST: a failed data read is a documented problem on both routes, never empty data", async () => {
  const id = await readyItem();
  h.setData(() => ({ status: 503, body: { status: "error", error: { message: "down" } } }));
  for (const [path, op] of [[`/items/${id}/data`, "get_item_data"], [`/items/${id}?include=data`, "get_item"]] as const) {
    const res = await call(path);
    assert.equal(res.status, 503, path);
    const problem = await conforms(res, op);
    assert.equal(problem.code, "data_request_failed", path);
    assert.deepEqual([problem.category, problem.recovery], ["unavailable", RETRY], path);
  }
  h.setData(() => ({ status: 401, body: { status: "error", error: { message: "expired" } } }));
  const refused = await call(`/items/${id}/data`);
  assert.equal(refused.status, 401);
  assert.deepEqual((await conforms(refused, "get_item_data")).recovery, { action: "reauthenticate", operation: null });
  h.setData(() => ({ status: 200, body: { status: "success", data: null } }));
  const empty = await call(`/items/${id}/data`);
  assert.equal(empty.status, 200);
  assert.equal(await conforms(empty, "get_item_data"), null);
});
