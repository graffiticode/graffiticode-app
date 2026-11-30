// node:test via tsx: `npm test`. The continuation client (continuation-client.ts) over a fake
// fetch: its configuration, its headers, and failing closed on anything but the routes' answer:
// permanent only for the api's own refusal, temporary for anything it can't trust.
// Against the real api routes: tests/baseline/continuations.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { ContinuationCallError, buildContinuationClient, parseContinuationClientConfig } from "../src/continuation-client.js";
import { mintSessionToken } from "../src/lib/free-plan-session-token.js";

const AUDIENCE = "urn:graffiticode:continuations";
type Sent = { url: string; headers: Record<string, string>; body: any };

const fakeClient = (respond: (sent: Sent) => { status: number; body: string } | Promise<never>, identity = async (aud: string) => `id-token-for:${aud}`) => {
  const sent: Sent[] = [];
  const client = buildContinuationClient({
    audience: AUDIENCE,
    apiUrl: "http://api.test/",
    identityToken: identity,
    fetch: async (url, init) => {
      const s = { url, headers: init.headers, body: JSON.parse(init.body) };
      sent.push(s);
      const r = await respond(s);
      return { status: r.status, text: async () => r.body };
    },
  });
  return { client, sent };
};
const ok = (data: unknown) => ({ status: 200, body: JSON.stringify({ status: "success", data, error: null }) });
const refused = (status: number, reason: string, temporary = false) =>
  ({ status, body: JSON.stringify({ status: "error", error: { code: status, reason, temporary, message: reason }, data: null }) });
const view = (over: Record<string, unknown> = {}) => ({ opId: "op-1", namespace: "production", state: "registered", session: "S", source: "S", destination: "D", expectedRevision: 0, revision: 1, ack: {}, result: null, cancelReason: null, ...over });
const request = { opId: "op-1", session: "S", source: "S", sourceVersion: 7, expectedRevision: 0, proof: { kind: "transfer" as const }, recipient: { kind: "user" as const, uid: "bob", installation: "graffiticode" } };

test("inactive without an explicit audience, never the caller-context one", () => {
  assert.equal(parseContinuationClientConfig({}, "http://api"), null);
  assert.equal(parseContinuationClientConfig({ CONTINUATION_API_URL: "http://api" }, "http://api"), null);
  assert.match((parseContinuationClientConfig({ CONTINUATION_API_AUDIENCE: "urn:graffiticode:api" }, "http://api") as any).error, /differ/);
  assert.match((parseContinuationClientConfig({ CONTINUATION_API_AUDIENCE: "x", CALLER_CONTEXT_AUDIENCE: "x" }, "http://api") as any).error, /differ/);
  assert.match((parseContinuationClientConfig({ CONTINUATION_API_AUDIENCE: AUDIENCE }) as any).error, /api url/);
  assert.deepEqual(parseContinuationClientConfig({ CONTINUATION_API_AUDIENCE: AUDIENCE, CONTINUATION_API_URL: "http://cont/" }, "http://api"), { audience: AUDIENCE, apiUrl: "http://cont" });
  assert.deepEqual(parseContinuationClientConfig({ CONTINUATION_API_AUDIENCE: AUDIENCE }, "http://api"), { audience: AUDIENCE, apiUrl: "http://api" });
});

test("C0 carries the service identity, the respondent's token, and an attested workspace only", async () => {
  const { client, sent } = fakeClient(() => ok({ ...view(), replay: false }));
  await client.register(request, { accessToken: "user-token" });
  assert.equal(sent[0].url, "http://api.test/internal/continuations/register");
  assert.equal(sent[0].headers["X-Caller-Identity"], `id-token-for:${AUDIENCE}`);
  assert.equal(sent[0].headers.Authorization, "Bearer user-token");
  assert.equal(sent[0].headers["X-Attested-Workspace"], undefined);
  assert.deepEqual(sent[0].body, request);
  // A workspace needs a signed credential covering it; a raw uuid or another workspace's is refused unsent.
  const salt = process.env.FREE_PLAN_NAMESPACE_SALT;
  process.env.FREE_PLAN_NAMESPACE_SALT = "test-salt";
  try {
    const token = await mintSessionToken({ sessionNamespace: "ws-a", sessionUuid: "u" });
    await client.register(request, { accessToken: "t", workspace: "ws-a", workspaceCredential: token });
    assert.equal(sent[1].headers["X-Attested-Workspace"], "ws-a");
    for (const workspaceCredential of ["8f1c2d3e-0000-4000-8000-000000000000", token]) {
      await assert.rejects(client.register(request, { accessToken: "t", workspace: workspaceCredential === token ? "ws-b" : "ws-a", workspaceCredential }), (e: any) => e.reason === "workspace-unattested");
    }
    assert.equal(sent.length, 2);
  } finally {
    if (salt === undefined) delete process.env.FREE_PLAN_NAMESPACE_SALT; else process.env.FREE_PLAN_NAMESPACE_SALT = salt;
  }
  await assert.rejects(client.register(request, { accessToken: "" }), (e: any) => e.reason === "respondent-credential-missing");
  assert.equal(sent.length, 2);
});

test("fails closed: refusals keep their reason; anything unreadable is temporary", async () => {
  const cases: Array<[string, () => any, string, boolean]> = [
    ["a permanent refusal", () => refused(409, "revision-changed"), "revision-changed", false],
    ["a temporary refusal", () => refused(409, "respondent-continuing", true), "respondent-continuing", true],
    ["a 503", () => refused(503, "continuation-unavailable"), "continuation-unavailable", true],
    ["routes not mounted", () => ({ status: 404, body: "<html>Cannot POST</html>" }), "continuation-unavailable", true],
    ["an empty success", () => ({ status: 200, body: JSON.stringify({ status: "success", data: null }) }), "continuation-unavailable", true],
    ["an error without a reason", () => ({ status: 400, body: JSON.stringify({ status: "error", error: {} }) }), "continuation-unavailable", true],
    ["the network", () => Promise.reject(new Error("ECONNRESET")), "continuation-unavailable", true],
    ["another operation", () => ok(view({ opId: "op-2" })), "continuation-response-invalid", true],
    ["another namespace", () => ok(view({ namespace: "canary" })), "continuation-response-invalid", true],
  ];
  for (const [name, respond, reason, temporary] of cases) {
    const { client } = fakeClient(respond as any);
    await assert.rejects(client.prepare({ opId: "op-1", namespace: "production" }), (e: any) => {
      assert.ok(e instanceof ContinuationCallError, name);
      assert.equal(e.reason, reason, name);
      assert.equal(e.temporary, temporary, name);
      return true;
    });
  }
  // No identity token: temporary, and nothing sent.
  const { client, sent } = fakeClient(() => ok(view()), async () => { throw new Error("no metadata server"); });
  await assert.rejects(client.activate({ opId: "op-1", namespace: "production" }), (e: any) => e.reason === "continuation-identity-unavailable" && e.temporary);
  assert.equal(sent.length, 0);
});

test("a registration or settlement that isn't of this request is refused", async () => {
  const { client } = fakeClient(() => ok({ ...view({ expectedRevision: 1 }), replay: true }));
  await assert.rejects(client.register(request, { accessToken: "t" }), (e: any) => e.reason === "continuation-response-invalid");
  const settled = fakeClient(() => ok({ opId: "op-1", settled: true, outcome: "cancelled", createdAt: 1 }));
  await assert.rejects(settled.client.ackSettled({ opId: "op-1", namespace: "production", outcome: "completed" }), (e: any) => e.reason === "continuation-response-invalid");
  const done = view({ state: "completed", ack: { finalized: { revision: 1, destination: "D", source: "S" } }, result: { revision: 1, destination: "D" } });
  const status = fakeClient(() => ok({ operation: done, settlement: { opId: "op-1", settled: false, createdAt: 1 } }));
  const st = await status.client.status({ opId: "op-1" });
  assert.equal(st.operation.state, "completed");
  assert.deepEqual(status.sent[0].body, { opId: "op-1" });
});

test("an incomplete or inconsistent operation is refused, whatever its status", async () => {
  const D = "D";
  const finalized = { revision: 1, destination: D, source: "S", at: 5 };
  const bad: Array<[string, Record<string, unknown>]> = [
    ["only opId and namespace", { opId: "op-1", namespace: "production" }],
    ["an unknown state", view({ state: "done" })],
    ["an unknown namespace", view({ namespace: "staging" })],
    ["no destination", view({ destination: "" })],
    ["a revision that isn't the next", view({ revision: 2 })],
    ["no ack record", view({ ack: null })],
    ["a registered operation with an acknowledgement", view({ ack: { finalized } })],
    ["an acknowledgement for another destination", view({ state: "prepared", ack: { finalized: { ...finalized, destination: "E" } } })],
    ["completed without the acknowledgement", view({ state: "completed", result: { revision: 1, destination: D } })],
    ["completed without a result", view({ state: "completed", ack: { finalized } })],
    ["completed with another result", view({ state: "completed", ack: { finalized }, result: { revision: 1, destination: "E" } })],
    ["a result before completion", view({ state: "prepared", ack: { finalized }, result: { revision: 1, destination: D } })],
    ["a cancel reason before cancellation", view({ cancelReason: "abandoned" })],
  ];
  for (const [name, data] of bad) {
    const { client } = fakeClient(() => ok(data));
    await assert.rejects(client.prepare({ opId: "op-1", namespace: "production" }), (e: any) => e.reason === "continuation-response-invalid" && e.temporary && e.status === null, name);
    const wrapped = fakeClient(() => ok({ operation: data, settlement: null }));
    await assert.rejects(wrapped.client.status({ opId: "op-1" }), (e: any) => e.reason === "continuation-response-invalid", `${name} (status)`);
  }
  // The well-formed phases pass.
  for (const data of [view(), view({ state: "prepared" }), view({ state: "prepared", ack: { finalized } }),
    view({ state: "completed", ack: { finalized }, result: { revision: 1, destination: D } }), view({ state: "cancelled", cancelReason: "abandoned" }),
    view({ state: "cancelled", ack: { finalized }, cancelReason: null })]) {
    const { client } = fakeClient(() => ok(data));
    assert.equal((await client.prepare({ opId: "op-1", namespace: "production" })).state, data.state);
  }
  // A malformed settlement in a status answer.
  const { client } = fakeClient(() => ok({ operation: view(), settlement: { opId: "op-1", settled: "yes" } }));
  await assert.rejects(client.status({ opId: "op-1" }), (e: any) => e.reason === "continuation-response-invalid");
});

test("discovery pages and the guarded cancel: their shapes, and failing closed", async () => {
  const hex = "a".repeat(64);
  const page = fakeClient(() => ok({ operations: [{ opId: "op-1", createdAt: 5 }], next: hex }));
  assert.deepEqual(await page.client.unsettled({ namespace: "production", before: 10, limit: 2 }), { operations: [{ opId: "op-1", createdAt: 5 }], next: hex });
  assert.deepEqual(page.sent[0].body, { namespace: "production", before: 10, limit: 2, after: null });
  for (const bad of [
    { operations: [{ opId: "op-1", createdAt: 11 }], next: null }, // newer than asked
    { operations: [{ opId: "", createdAt: 5 }], next: null },
    { operations: [{ opId: "a", createdAt: 1 }, { opId: "b", createdAt: 1 }, { opId: "c", createdAt: 1 }], next: null }, // over the limit
    { operations: [], next: "not-a-cursor" },
    { next: null },
  ]) {
    const { client } = fakeClient(() => ok(bad));
    await assert.rejects(client.unsettled({ namespace: "production", before: 10, limit: 2 }), (e: any) => e.reason === "continuation-response-invalid" && e.temporary);
  }
  const cancel = fakeClient(() => ok(view({ state: "cancelled", cancelReason: "abandoned" })));
  await cancel.client.cancel({ opId: "op-1", namespace: "production", reason: "abandoned", ifPhase: { state: "registered", ackFinalized: false } });
  assert.deepEqual(cancel.sent[0].body, { opId: "op-1", namespace: "production", reason: "abandoned", ifPhase: { state: "registered", ackFinalized: false } });
});
