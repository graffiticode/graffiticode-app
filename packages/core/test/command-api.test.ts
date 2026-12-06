import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configFromPublic, setCoreConfig } from "../src/config.js";
import { getApiCommand, postApiCommand } from "../src/lib/api.js";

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

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("postApiCommand: POST /command, the token in a header (never the URL), no connection, the key in the body", async () => {
  const calls = withFetch(async () => json(200, { status: "success", data: { commandId: "c:1", outcome: "completed" } }));
  const answer = await postApiCommand({ accessToken: TOKEN, id: "task-1", idempotencyKey: "snap:item-1:k" });
  assert.deepEqual(answer, { status: 200, body: { status: "success", data: { commandId: "c:1", outcome: "completed" } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API}/command`);
  assert.equal(calls[0].url.includes(TOKEN), false);
  assert.equal(calls[0].init.method, "POST");
  assert.equal((calls[0].init.headers as any).authorization, TOKEN);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { id: "task-1", data: {}, idempotencyKey: "snap:item-1:k" });
});

test("postApiCommand: a refusal keeps its status and body; nothing thrown", async () => {
  withFetch(async () => json(409, { status: "error", error: { reason: "idempotency-key-reused" }, data: null }));
  const answer = await postApiCommand({ accessToken: TOKEN, id: "task-1", idempotencyKey: "snap:item-1:k" });
  assert.equal(answer.status, 409);
  assert.equal(answer.body.error.reason, "idempotency-key-reused");
});

test("postApiCommand: no answer is status 0; an unreadable body is null", async () => {
  withFetch(async () => { throw new TypeError("fetch failed"); });
  assert.deepEqual(await postApiCommand({ accessToken: TOKEN, id: "t", idempotencyKey: "snap:i:k" }), { status: 0, body: null });
  withFetch(async () => new Response("<html>bad gateway</html>", { status: 502 }));
  assert.deepEqual(await postApiCommand({ accessToken: TOKEN, id: "t", idempotencyKey: "snap:i:k" }), { status: 502, body: null });
});

test("getApiCommand: GET the statusUrl with the token in a header", async () => {
  const calls = withFetch(async () => json(200, { status: "success", data: { commandId: "c:1", outcome: "pending" } }));
  const answer = await getApiCommand({ accessToken: TOKEN, statusUrl: "/command/c%3A1" });
  assert.equal(answer.body.data.outcome, "pending");
  assert.equal(calls[0].url, `${API}/command/c%3A1`);
  assert.equal(calls[0].init.method, "GET");
  assert.equal((calls[0].init.headers as any).authorization, TOKEN);
});
