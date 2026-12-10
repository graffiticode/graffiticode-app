// Console-signed act-as grants: MCP and OpenAPI reserve generations and record
// saves in-process, but ask the console's POST /api/internal/act-as-grant for
// each grant instead of holding ACT_AS_GRANT_SECRET (core/src/act-as-grants.ts,
// console/src/lib/act-as-grant.ts).
//
// The harness runs everything in one process with one configuration, so the
// secret stays set while the producers run in console mode: a test that sees
// a failure here therefore also shows there is no fallback to local signing.
process.env.GRAFFITICODE_BACKEND = "core";
process.env.GENERATION_PROTOCOL = "v2";
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { start, userToken, delegatedToken, ACT_AS_SECRET, type Harness } from "./harness";
import { createItem, ok } from "./helpers";

const MCP = "mcp-run@graffiticode-app.iam.gserviceaccount.com";
const OPENAPI = "openapi-run@graffiticode-app.iam.gserviceaccount.com";
const CONSOLE = "console-run@graffiticode-app.iam.gserviceaccount.com";
const AUDIENCE = "urn:graffiticode:console:act-as-grant";
const DESCRIPTION = "Write a short literary passage about a lighthouse keeper.";

let h: Harness;
let tools: any;
let app: any;
let config: any;
let identity: any;
let protocol: any;
let readiness: any;
let realFetch: typeof fetch;
let grantCalls: Array<{ status: number; identity: string; authorization: string; body: any }>;
const grantUrl = () => `${h.consoleOrigin}/api/internal/act-as-grant`;

before(async () => {
  h = await start();
  process.env.GRAFFITICODE_CONSOLE_URL = `${h.consoleOrigin}/api`;
  process.env.GRAFFITICODE_API_URL = h.backendOrigin;
  process.env.OPENAPI_PUBLIC_URL = "https://openapi.test/v1";
  tools = await import("../../packages/mcp-server/src/tools");
  app = (await import("../../packages/openapi-server/src/app.ts")).createApp();
  config = await import("@graffiticode-app/core/config");
  identity = await import("@graffiticode-app/core/act-as");
  protocol = await import("@graffiticode-app/core/generation-protocol");
  readiness = await import("@graffiticode-app/core/readiness");
  // Record every request to the grant route, as the producer sends it.
  realFetch = globalThis.fetch;
  const harnessFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (!url.endsWith("/api/internal/act-as-grant")) return harnessFetch(input, init);
    const res = await harnessFetch(input, init);
    const headers = new Headers(init?.headers);
    grantCalls.push({
      status: res.status,
      identity: headers.get("x-caller-identity") ?? "",
      authorization: headers.get("authorization") ?? "",
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    return res;
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  config?.setCoreConfig(null);
  await h?.stop();
});

// The producers in console mode, calling as `caller`; the worker's own act-as
// exchange still presents console-run@.
function consoleMode(caller: string, url = grantUrl()) {
  const base = config.configFromEnv();
  config.setCoreConfig({ ...base, actAs: { ...base.actAs, signer: "console", grantUrl: url } });
  identity.setIdentityTokenProvider(async (audience: string) => `idt|${audience === AUDIENCE ? caller : CONSOLE}|${audience}`);
}

beforeEach(async () => {
  await h.resetFirestore();
  await h.db.doc("system/generation-protocol").set({ minProtocol: 2 });
  protocol.resetProtocolFloorCache();
  grantCalls = [];
});
afterEach(() => {
  config.setCoreConfig(null);
  identity.setIdentityTokenProvider(async (audience: string) => `idt|${CONSOLE}|${audience}`);
});

function verifyGrant(token: string) {
  const [payload, sig] = token.split(".");
  const want = createHmac("sha256", ACT_AS_SECRET).update(`act-as.v1.${payload}`).digest("base64url");
  assert.equal(sig, want, "signed with the console's ACT_AS_GRANT_SECRET in the backend's format");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

const mcpCtx = (uid: string) => ({ auth: { type: "firebase", token: userToken(uid), source: "raw" }, clientKind: "baseline" });
const countDocs = async (path: string) => (await h.db.collection(path).get()).size;

async function grant(callerIdentity: string | null, user: string | null, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (callerIdentity) headers["x-caller-identity"] = callerIdentity;
  if (user) headers.authorization = `Bearer ${user}`;
  const res = await realFetch(grantUrl(), { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
}
const asMcp = `idt|${MCP}|${AUDIENCE}`;
const GENERATION_ID = "0b6d3c1e-8a3f-4c55-9a1e-2f7d6b4c8e10";

// --- the producers ----------------------------------------------------------

test("MCP create_item gets its generation grant from the console, as mcp-run@ for the signed-in user", async () => {
  consoleMode(MCP);
  const c = await tools.handleToolCall(mcpCtx("alice"), "create_item", { language: "L0175", description: DESCRIPTION });
  await h.drainJobs();
  const { generationId } = h.jobPayloads.at(-1);
  assert.equal(grantCalls.length, 1);
  assert.deepEqual(grantCalls[0], {
    status: 200, identity: asMcp, authorization: `Bearer ${userToken("alice")}`,
    body: { flow: "generation", generationId },
  }, "only the flow and its id: no uid, purpose, subject or expiry");
  const job = (await h.db.doc(`generation-jobs/${generationId}`).get()).data();
  const g = verifyGrant(job.envelope.actAsGrant);
  assert.deepEqual([g.p, g.u, g.s], ["generation", "alice", generationId]);
  assert.ok(g.n > Date.now() + 59 * 60_000 && g.n <= Date.now() + 60 * 60_000, "GENERATION_GRANT_MS");
  assert.equal(job.dispatch.state, "completed", "the worker exchanged the console's grant");
  assert.equal((await h.db.doc(`users/alice/items/${c.item_id}`).get()).data().generationStatus, "ready");
});

test("OpenAPI create gets its generation grant from the console, as openapi-run@", async () => {
  consoleMode(OPENAPI);
  const res = await app.request("http://x/v1/items", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken("alice")}` },
    body: JSON.stringify({ language: "L0175", description: DESCRIPTION }),
  });
  assert.equal(res.status, 202);
  await h.drainJobs();
  const { generationId } = h.jobPayloads.at(-1);
  assert.equal(grantCalls.length, 1);
  assert.equal(grantCalls[0].identity, `idt|${OPENAPI}|${AUDIENCE}`);
  const job = (await h.db.doc(`generation-jobs/${generationId}`).get()).data();
  assert.deepEqual((({ p, u, s }) => [p, u, s])(verifyGrant(job.envelope.actAsGrant)), ["generation", "alice", generationId]);
  assert.equal(job.dispatch.state, "completed");
});

test("a free-plan create asks for no grant", async () => {
  consoleMode(MCP);
  const { mintSessionToken } = await import("@graffiticode-app/core/lib/free-plan-session-token");
  const { deriveSessionNamespace } = await import("@graffiticode-app/core/lib/free-plan-context");
  const uuid = "6f1d2b9a-4c3e-4f7a-8b2d-1e0c9a8b7d6f";
  const res = await app.request("http://x/v1/items", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Graffiticode-Workspace": await mintSessionToken({ sessionNamespace: deriveSessionNamespace(uuid), sessionUuid: uuid }),
    },
    body: JSON.stringify({ language: "L0175", description: DESCRIPTION }),
  });
  assert.equal(res.status, 202);
  await h.drainJobs();
  assert.equal(grantCalls.length, 0);
  const job = (await h.db.doc(`generation-jobs/${h.jobPayloads.at(-1).generationId}`).get()).data();
  assert.equal(job.envelope.actAsGrant, null);
});

test("a save's connection-write grant comes from the console, bound to the save and its task", async () => {
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
  try {
    const alice = { token: userToken("alice") };
    const item = await createItem(h, alice, { lang: "0176" });
    consoleMode(MCP);
    const next = h.addTask({ lang: "0176", code: { root: "2" } });
    ok(await h.gql(`mutation($id:String!,$t:String!){ updateItem(id:$id, taskId:$t){ taskId } }`, { id: item.id, t: next }, alice));
    const save = (await h.db.collection("effects").where("itemId", "==", item.id).get()).docs
      .map((d: any) => d.data()).find((e: any) => e.payload.taskId === next);
    assert.ok(save, "the save recorded its connection write");
    assert.equal(grantCalls.length, 1);
    assert.deepEqual(grantCalls[0].body, { flow: "effect", sourceId: save.sourceId, kind: "connection_write", taskId: next });
    const g = verifyGrant(save.payload.effectGrant);
    assert.deepEqual([g.p, g.u, g.s], ["effect", "alice", `${save.sourceId}:connection_write:${next}`]);
    assert.ok(g.n > Date.now() + 7 * 24 * 60 * 60_000 - 60_000, "EFFECT_GRANT_MS");
  } finally {
    h.disablePolicy();
    h.setConnections([]);
  }
});

test("no fallback: a refused grant fails the create before anything is written, though the secret is present", async () => {
  // console-run@ isn't an allowed caller of the grant route.
  consoleMode(CONSOLE);
  await assert.rejects(tools.handleToolCall(mcpCtx("alice"), "create_item", { language: "L0175", description: DESCRIPTION }));
  assert.equal(grantCalls.length, 1);
  assert.equal(grantCalls[0].status, 403);
  assert.equal(h.jobPayloads.length, 0);
  assert.equal(await countDocs("generation-jobs"), 0);
  assert.equal(await countDocs("users/alice/items"), 0);
});

test("no fallback: an unreachable console fails the OpenAPI create, writing nothing", async () => {
  consoleMode(OPENAPI, "http://127.0.0.1:9/api/internal/act-as-grant");
  const res = await app.request("http://x/v1/items", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken("alice")}` },
    body: JSON.stringify({ language: "L0175", description: DESCRIPTION }),
  });
  assert.ok(res.status >= 500, `refused, not accepted (${res.status})`);
  assert.equal(h.jobPayloads.length, 0);
  assert.equal(await countDocs("generation-jobs"), 0);
  assert.equal(await countDocs("users/alice/items"), 0);
});

// --- the route --------------------------------------------------------------

test("the route grants only for the token's own user: a request can't name another", async () => {
  const bob = await grant(asMcp, userToken("bob"), { flow: "generation", generationId: GENERATION_ID });
  assert.equal(bob.status, 200);
  assert.equal(bob.cache, "no-store");
  assert.deepEqual((({ p, u, s }) => [p, u, s])(verifyGrant(bob.body.grant)), ["generation", "bob", GENERATION_ID]);
  for (const extra of [{ uid: "alice" }, { u: "alice" }, { purpose: "effect" }, { subject: "x" }, { notAfter: 1 }]) {
    const r = await grant(asMcp, userToken("bob"), { flow: "generation", generationId: GENERATION_ID, ...extra });
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.equal(r.body.grant, undefined);
  }
});

test("the route refuses service jobs, unknown flows and effects other than a save's connection write", async () => {
  for (const body of [
    { flow: "service-job", jobId: GENERATION_ID },
    { flow: "service_job", generationId: GENERATION_ID },
    { flow: "act-as", generationId: GENERATION_ID },
    { flow: "effect", sourceId: `save-${GENERATION_ID}`, kind: "stripe_meter", taskId: "t1" },
    { flow: "effect", sourceId: GENERATION_ID, kind: "connection_write", taskId: "t1" },
    { flow: "effect", sourceId: `save-${GENERATION_ID}`, kind: "connection_write", taskId: "a:b" },
    { flow: "generation", generationId: "not-a-uuid" },
    {},
  ]) {
    const r = await grant(asMcp, userToken("alice"), body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("the route refuses callers other than mcp-run@ and openapi-run@, and requests without a verified user token", async () => {
  const body = { flow: "generation", generationId: GENERATION_ID };
  assert.equal((await grant(null, userToken("alice"), body)).status, 403);
  assert.equal((await grant(`idt|${CONSOLE}|${AUDIENCE}`, userToken("alice"), body)).status, 403);
  assert.equal((await grant(`idt|${MCP}|urn:graffiticode:auth`, userToken("alice"), body)).status, 403, "wrong audience");
  assert.equal((await grant(`idt|${OPENAPI}|${AUDIENCE}`, userToken("alice"), body)).status, 200);
  assert.equal((await grant(asMcp, null, body)).status, 401);
  assert.equal((await grant(asMcp, "not-a-user-token", body)).status, 401);
});

test("a delegated credential (verified claims carrying act) gets no grant, for a generation or an effect", async () => {
  const requests = [
    { flow: "generation", generationId: GENERATION_ID },
    { flow: "effect", sourceId: `save-${GENERATION_ID}`, kind: "connection_write", taskId: "t1" },
  ];
  for (const body of requests) {
    const delegated = await grant(asMcp, delegatedToken("alice"), body);
    assert.equal(delegated.status, 401, body.flow);
    assert.equal(delegated.body?.grant, undefined, body.flow);
    const fromOpenApi = await grant(`idt|${OPENAPI}|${AUDIENCE}`, delegatedToken("alice"), body);
    assert.equal(fromOpenApi.status, 401, `${body.flow} via openapi`);
    // The same user's own sign-in token is granted.
    assert.equal((await grant(asMcp, userToken("alice"), body)).status, 200, `${body.flow} own token`);
  }
});

test("an auth outage is 503 and issues no grant; a refused token is 401", async () => {
  const body = { flow: "generation", generationId: GENERATION_ID };
  h.setAuthVerifyDown(true);
  try {
    const r = await grant(asMcp, userToken("alice"), body);
    assert.equal(r.status, 503);
    assert.equal(r.body?.grant, undefined);
  } finally {
    h.setAuthVerifyDown(false);
  }
  assert.equal((await grant(asMcp, "not-a-user-token", body)).status, 401);
  assert.equal((await grant(asMcp, userToken("alice"), body)).status, 200);
});

// --- readiness --------------------------------------------------------------

test("readiness: console mode needs the route and refuses a mounted secret; local mode needs the secret", async () => {
  const base = config.configFromEnv();
  const ready = async (actAs: Record<string, unknown>) => {
    config.setCoreConfig({ ...base, actAs: { ...base.actAs, ...actAs } });
    return (await readiness.coreReadiness({ queue: false })).checks.config;
  };
  assert.equal(await ready({ signer: "console", grantSecret: "" }), "ok");
  assert.match(await ready({ signer: "console", grantSecret: ACT_AS_SECRET }), /ACT_AS_GRANT_SECRET is set/);
  assert.match(await ready({ signer: "console", grantSecret: "", grantUrl: "" }), /missing ACT_AS_GRANT_URL/);
  assert.equal(await ready({ signer: "local" }), "ok");
  assert.match(await ready({ signer: "local", grantSecret: "" }), /missing ACT_AS_GRANT_SECRET/);
  assert.match(await ready({ signer: "remote" }), /must be local or console/);
});

test("readiness in console mode checks the route accepts this service, without asking for a grant", async () => {
  const run = async (caller: string, url?: string) => {
    consoleMode(caller, url);
    const base = config.coreConfig();
    config.setCoreConfig({ ...base, actAs: { ...base.actAs, grantSecret: "" } });
    return (await readiness.coreReadiness({ queue: false })).checks;
  };
  const ok = await run(MCP);
  assert.equal(ok.actAsGrant, "ok");
  assert.equal(ok.config, "ok");
  assert.deepEqual(grantCalls.map(c => [c.status, c.body, c.authorization]), [[400, {}, ""]], "no user token, no flow, no grant");
  assert.match((await run(CONSOLE)).actAsGrant, /answered 403/);
  assert.match((await run(OPENAPI, "http://127.0.0.1:9/api/internal/act-as-grant")).actAsGrant, /fetch failed|ECONNREFUSED/);
});
