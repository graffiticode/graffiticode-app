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

// Review of #162 (1): the GraphQL backend's own request to the console can
// fail before any GraphQL answer. A proxy in front of the real console fails
// only the data query, as `mode` says; everything else reaches the console.
const SENTINEL = "SNTL162-console-body";
async function withConsoleFailing(mode: "drop" | "unreadable" | "bad-data" | "503" | "401" | "free-plan", fn: () => Promise<void>) {
  const http = await import("node:http");
  const upstream = `${h.consoleOrigin}/api`;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    if (body.includes("GetData")) {
      if (mode === "drop") return req.socket.destroy();
      if (mode === "unreadable") { res.writeHead(200, { "content-type": "application/json" }); return res.end(`<html>${SENTINEL}</html>`); }
      // A valid GraphQL answer whose serialized data isn't JSON.
      if (mode === "bad-data") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ data: { data: `${SENTINEL} {not json` } })); }
      if (mode === "free-plan") { res.writeHead(429, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "free_plan_rate_limited", message: "Slow down.", retry_after_seconds: 3 })); }
      res.writeHead(mode === "503" ? 503 : 401, { "content-type": "text/plain" });
      return res.end(`${SENTINEL} upstream detail`);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && k !== "host" && k !== "content-length") headers[k] = v;
    const r = await fetch(upstream, { method: req.method, headers, body: req.method === "POST" ? body : undefined });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(await r.text());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const previous = process.env.GRAFFITICODE_CONSOLE_URL;
  process.env.GRAFFITICODE_CONSOLE_URL = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await fn();
  } finally {
    process.env.GRAFFITICODE_CONSOLE_URL = previous;
    await new Promise(resolve => server.close(resolve));
  }
}

// update_item on the GraphQL backend: its error, whether anything started,
// and everything logged meanwhile.
async function updateViaConsole(mode: Parameters<typeof withConsoleFailing>[0]) {
  delete process.env.GRAFFITICODE_BACKEND;
  api.__resetCatalogForTest();
  const id = await readyItem();
  const [jobs, models] = [h.jobPayloads.length, h.llmRequests.length];
  const logged: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  for (const k of ["log", "error", "warn"] as const) console[k] = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  let error: any = null;
  try {
    await withConsoleFailing(mode, async () => {
      error = await tools.handleToolCall(ctx, "update_item", { item_id: id, modification: "Make it shorter." }).then(() => null, (e: any) => e);
    });
  } finally {
    Object.assign(console, originals);
  }
  return { error, started: h.jobPayloads.length > jobs, modelCalled: h.llmRequests.length > models, logged };
}

test("the GraphQL backend's own failures reaching the console are structured, safe and stop the update (#162)", async () => {
  for (const [mode, publicError, message] of [
    ["drop", failed("unavailable", RETRY), /didn't answer/],
    ["unreadable", failed("unavailable", RETRY), /cut off/],
    ["bad-data", failed("unavailable", RETRY), /cut off/],
    ["503", failed("unavailable", RETRY), /refused the request \(503\)/],
    ["401", failed("authentication", { action: "reauthenticate", operation: null }), /refused the request \(401\)/],
  ] as const) {
    const r = await updateViaConsole(mode);
    assert.ok(r.error instanceof structured.StructuredToolError, `${mode}: ${r.error?.name}: ${r.error?.message}`);
    assert.deepEqual(r.error.publicError, publicError, mode);
    assert.match(r.error.message, message, mode);
    assert.ok(!r.error.message.includes(SENTINEL), `${mode}: the console's body is not in the message`);
    assert.ok(!r.logged.some(l => l.includes(SENTINEL)), `${mode}: nor in any log line`);
    assert.deepEqual([r.started, r.modelCalled], [false, false], `${mode}: nothing started`);
  }
});

test("a typed free-plan refusal from the console is kept as it was (#162)", async () => {
  const r = await updateViaConsole("free-plan");
  assert.equal(r.error?.name, "FreePlanLimitError", String(r.error?.message));
  assert.deepEqual([r.started, r.modelCalled], [false, false]);
});

// Review of #162 (2): a lost or refused compile's fields come only from a
// request's diagnostic, never from the program's own (edit-source).
test("a lost compile led by a source diagnostic is still an outage, not an edit (#162)", async () => {
  const source = { message: "Syntax error", from: 1, to: 2, code: "syntax-error", reason: "syntax-error", category: "malformed", recovery: { action: "edit-source", operation: null } };
  await stops(() => ({ status: 200, body: { status: "success", data: { errors: [source, { message: "lost", from: -1, to: -1 }], responseLost: true } } }),
    failed("unavailable", RETRY), /compile didn't answer/);
  await stops(() => ({ status: 200, body: { status: "success", data: { errors: [source, { message: "denied", from: -1, to: -1, code: "not-granted", category: "permission", recovery: { action: "change-connection", operation: null } }], refused: true } } }),
    failed("permission", { action: "change-connection", operation: null }, "not-granted"), /compile was refused/);
  await stops(() => ({ status: 200, body: { status: "success", data: { errors: [source], refused: true } } }),
    failed("permission", { action: "none", operation: null }), /compile was refused/);
});

// Review of #162 (3): REST keeps the api's validated reason, on both routes,
// as MCP does (the refused-request test above, on both backends).
test("REST keeps the api's reason on both data routes (#162)", async () => {
  const id = await readyItem();
  h.setData(() => ({ status: 403, body: { status: "error", error: { message: "no", reason: "not-granted", category: "permission", recovery: { action: "change-connection", operation: null } } } }));
  for (const [path, op] of [[`/items/${id}/data`, "get_item_data"], [`/items/${id}?include=data`, "get_item"]] as const) {
    const res = await call(path);
    assert.equal(res.status, 403, path);
    const problem = await conforms(res, op);
    assert.deepEqual([problem.code, problem.reason, problem.category, problem.recovery],
      ["data_request_failed", "not-granted", "permission", { action: "change-connection", operation: null }], path);
  }
  h.setData(() => ({ status: 403, body: { status: "error", error: { message: "no", reason: "Not A Reason!", category: "permission" } } }));
  const invalid = await conforms(await call(`/items/${id}/data`), "get_item_data");
  assert.equal(invalid.reason, undefined, "an invalid reason is dropped");
});

// Review of #170 (2b): a relayed reason's own status, on both data routes, is
// documented (429, 404) and only while its category is still its own: an
// explicit upstream category wins (common statusFor, #523).
test("REST: a relayed reason's own status applies only in its own category, on both data routes (#170)", async () => {
  const id = await readyItem();
  const retry = { action: "retry-same-key", operation: null };
  const cases: Array<[number, Record<string, unknown>, number, string]> = [
    [429, { reason: "rate-limited", category: "unavailable", recovery: retry }, 429, "unavailable"],
    [429, { reason: "rate-limited", recovery: retry }, 429, "unavailable"],
    [429, { reason: "rate-limited", category: "permission", recovery: { action: "none", operation: null } }, 403, "permission"],
    [404, { reason: "command-not-found", category: "permission" }, 404, "permission"],
    [404, { reason: "command-not-found", category: "malformed" }, 400, "malformed"],
  ];
  for (const [upstream, error, expected, category] of cases) {
    h.setData(() => ({ status: upstream, body: { status: "error", error: { message: "refused", ...error } } }));
    for (const [path, op] of [[`/items/${id}/data`, "get_item_data"], [`/items/${id}?include=data`, "get_item"]] as const) {
      const res = await call(path);
      assert.equal(res.status, expected, `${path} ${JSON.stringify(error)}`);
      const problem = await conforms(res, op);
      assert.deepEqual([problem.code, problem.reason, problem.category], ["data_request_failed", error.reason, category], path);
      if (error.recovery) assert.deepEqual(problem.recovery, error.recovery, path);
    }
  }
});
