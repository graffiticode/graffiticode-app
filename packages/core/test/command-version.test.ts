// D-4: the command client at its HTTP boundary, through a real local server
// (not a mocked postCommand): version 2's header, its 202 answer, the HTTP
// status beside the body, and status reads with no version.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { configFromPublic, setCoreConfig } from "../src/config.js";
import { COMMAND_VERSION_HEADER, getCommand, postCommand, postCommandAnswer } from "../src/lib/task-api.js";

type Seen = { method: string; url: string; version: string | null; authorization: string | null; body: any };
let server: http.Server;
let origin: string;
const seen: Seen[] = [];
let answer: (req: Seen) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      const v = req.headers[COMMAND_VERSION_HEADER.toLowerCase()];
      const s: Seen = { method: req.method!, url: req.url!, version: typeof v === "string" ? v : null, authorization: req.headers.authorization ?? null, body: raw ? JSON.parse(raw) : null };
      seen.push(s);
      const { status, body } = answer(s);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const base = configFromPublic({ hosts: { api: origin, auth: "", console: "" }, auth: { firebase: { apiKey: "" } } } as any);
  setCoreConfig({ ...base, apiUrl: origin });
});
after(() => { server.close(); setCoreConfig(null); });
afterEach(() => { seen.length = 0; });

const REQUEST = { authToken: "user-token", id: "task-1", connectionId: "conn-1", idempotencyKey: "save:k" };
const pending = { status: "success", data: { commandId: "c:1", outcome: "pending", result: "none", statusUrl: "/command/c%3A1" }, error: null };

test("version 2: the header is sent, and a 202 answer is returned with its status, not thrown", async () => {
  answer = () => ({ status: 202, body: pending });
  const res = await postCommandAnswer({ ...REQUEST, version: 2 });
  assert.equal(res.httpStatus, 202);
  assert.deepEqual(res.body, pending);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "/command");
  assert.equal(seen[0].version, "2");
  assert.equal(seen[0].authorization, "user-token");
  assert.deepEqual(seen[0].body, { id: "task-1", data: {}, connectionId: "conn-1", idempotencyKey: "save:k" });
});

test("version 1 (the default): no version header", async () => {
  answer = () => ({ status: 200, body: { status: "success", data: { commandId: "c:1", outcome: "completed" } } });
  const res = await postCommandAnswer(REQUEST);
  assert.equal(res.httpStatus, 200);
  assert.equal(seen[0].version, null);
  await postCommandAnswer({ ...REQUEST, version: 1 });
  assert.equal(seen[1].version, null);
});

test("a refusal comes back as its status and body: 400 command-version-unsupported, and a 503", async () => {
  const unsupported = { status: "error", error: { code: 400, message: "command refused", reason: "command-version-unsupported", detail: { version: "2" } }, data: null };
  answer = () => ({ status: 400, body: unsupported });
  assert.deepEqual(await postCommandAnswer({ ...REQUEST, version: 2 }), { httpStatus: 400, body: unsupported });
  answer = () => ({ status: 503, body: { status: "error", error: { code: 503, reason: "policy-unavailable" }, data: null } });
  assert.equal((await postCommandAnswer({ ...REQUEST, version: 2 })).httpStatus, 503);
});

test("postCommand still answers the body alone, and accepts 202", async () => {
  answer = () => ({ status: 202, body: pending });
  assert.deepEqual(await postCommand({ ...REQUEST, version: 2 }), pending);
});

test("a status read never carries a version header", async () => {
  answer = () => ({ status: 200, body: { status: "success", data: { commandId: "c:1", outcome: "completed" } } });
  const res = await getCommand({ authToken: "user-token", statusUrl: "/command/c%3A1" });
  assert.equal(res.data.outcome, "completed");
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].url, "/command/c%3A1");
  assert.equal(seen[0].version, null);
});
