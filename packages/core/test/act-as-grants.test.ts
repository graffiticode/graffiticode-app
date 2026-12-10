// Who signs act-as grants (src/act-as-grants.ts): the console, locally; MCP and
// OpenAPI by asking the console, with no fallback to signing themselves.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configFromEnv, setCoreConfig } from "../src/config.js";
import { setIdentityTokenProvider } from "../src/identity-token.js";
import { signActAsGrant } from "../src/act-as.js";
import {
  EFFECT_GRANT_MS, GENERATION_GRANT_MS, GrantRequestRefused, GrantUnavailable, grantClaims, grantFor, parseGrantRequest,
} from "../src/act-as-grants.js";

const SECRET = "unit-act-as-grant-secret-0123456789abcdef";
const GEN = "0b6d3c1e-8a3f-4c55-9a1e-2f7d6b4c8e10";
const SAVE = `save-${GEN}`;
const alice = { uid: "alice", token: "alice-token" };
const realFetch = globalThis.fetch;

const configure = (env: Record<string, string>) => setCoreConfig(configFromEnv({ CONSOLE_URL: "https://console.example.test", ...env }));
afterEach(() => { globalThis.fetch = realFetch; setCoreConfig(null); setIdentityTokenProvider(null); });

test("parses exactly the two existing flows, with only their ids", () => {
  assert.deepEqual(parseGrantRequest({ flow: "generation", generationId: GEN }), { flow: "generation", generationId: GEN });
  assert.deepEqual(parseGrantRequest({ flow: "effect", sourceId: SAVE, kind: "connection_write", taskId: "abc+def" }),
    { flow: "effect", sourceId: SAVE, kind: "connection_write", taskId: "abc+def" });
  for (const body of [
    null, [], "generation", {},
    { flow: "service-job", generationId: GEN },
    { flow: "generation", generationId: GEN, uid: "bob" },
    { flow: "generation", generationId: GEN, notAfter: Number.MAX_SAFE_INTEGER },
    { flow: "generation", generationId: "x" },
    { flow: "effect", sourceId: SAVE, kind: "connection_write", taskId: "t", subject: "s" },
    { flow: "effect", sourceId: GEN, kind: "connection_write", taskId: "t" },
    { flow: "effect", sourceId: SAVE, kind: "first_outcome", taskId: "t" },
    { flow: "effect", sourceId: SAVE, kind: "connection_write", taskId: "a:b" },
    { flow: "effect", sourceId: SAVE, kind: "connection_write", taskId: "" },
  ]) assert.throws(() => parseGrantRequest(body), GrantRequestRefused, JSON.stringify(body));
});

test("claims follow the existing rules: subject and expiry by flow", () => {
  assert.deepEqual(grantClaims("alice", { flow: "generation", generationId: GEN }, 1000),
    { purpose: "generation", uid: "alice", subject: GEN, notAfter: 1000 + GENERATION_GRANT_MS });
  assert.deepEqual(grantClaims("alice", { flow: "effect", sourceId: SAVE, kind: "connection_write", taskId: "t1" }, 1000),
    { purpose: "effect", uid: "alice", subject: `${SAVE}:connection_write:t1`, notAfter: 1000 + EFFECT_GRANT_MS });
  assert.equal(GENERATION_GRANT_MS, 60 * 60_000);
  assert.equal(EFFECT_GRANT_MS, 7 * 24 * 60 * 60_000);
});

test("local mode (the default) signs with the secret, byte for byte as before", async () => {
  configure({ ACT_AS_GRANT_SECRET: SECRET });
  globalThis.fetch = (async () => { throw new Error("local mode must not call out"); }) as typeof fetch;
  const got = await grantFor(alice, { flow: "generation", generationId: GEN }, 5000);
  assert.equal(got, signActAsGrant(SECRET, { purpose: "generation", uid: "alice", subject: GEN, notAfter: 5000 + GENERATION_GRANT_MS }));
  configure({});
  await assert.rejects(grantFor(alice, { flow: "generation", generationId: GEN }), /ACT_AS_GRANT_SECRET must be at least/);
});

test("console mode asks the route with this service's identity and the user's token", async () => {
  configure({ ACT_AS_GRANT_SIGNER: "console", ACT_AS_GRANT_SECRET: SECRET });
  const minted: string[] = [];
  setIdentityTokenProvider(async audience => { minted.push(audience); return "service-id-token"; });
  const sent: any[] = [];
  const consoleGrant = signActAsGrant("the-consoles-own-secret-0123456789abcdef", { purpose: "generation", uid: "alice", subject: GEN, notAfter: 1 });
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ grant: consoleGrant }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await grantFor(alice, { flow: "generation", generationId: GEN }), consoleGrant);
  assert.deepEqual(minted, ["urn:graffiticode:console:act-as-grant"]);
  assert.deepEqual(sent, [{
    url: "https://console.example.test/api/internal/act-as-grant",
    headers: { "Content-Type": "application/json", Authorization: "Bearer alice-token", "X-Caller-Identity": "service-id-token" },
    body: { flow: "generation", generationId: GEN },
  }]);
});

test("console mode never falls back to the secret: refusals, outages and wrong grants all fail", async () => {
  configure({ ACT_AS_GRANT_SIGNER: "console", ACT_AS_GRANT_URL: "https://console.example.test/x", ACT_AS_GRANT_SECRET: SECRET });
  setIdentityTokenProvider(async () => "service-id-token");
  const req = { flow: "generation" as const, generationId: GEN };
  const answer = (status: number, body: unknown) => { globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch; };
  const grantOf = (claims: Record<string, unknown>) => `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.mac`;
  for (const [status, body] of [
    [403, { error: "Forbidden" }],
    [401, { error: "Unauthorized" }],
    [503, { error: "Unavailable" }],
    [200, {}],
    [200, { grant: "garbage" }],
    [200, { grant: grantOf({ p: "generation", u: "bob", s: GEN, n: 1 }) }],
    [200, { grant: grantOf({ p: "effect", u: "alice", s: GEN, n: 1 }) }],
    [200, { grant: grantOf({ p: "generation", u: "alice", s: "other", n: 1 }) }],
  ] as const) {
    answer(status, body);
    await assert.rejects(grantFor(alice, req), GrantUnavailable, `${status} ${JSON.stringify(body)}`);
  }
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await assert.rejects(grantFor(alice, req), GrantUnavailable);
  setIdentityTokenProvider(async () => { throw new Error("no metadata server"); });
  await assert.rejects(grantFor(alice, req), GrantUnavailable);
  await assert.rejects(grantFor({ uid: "alice", token: "" }, req), GrantUnavailable);
  configure({ ACT_AS_GRANT_SIGNER: "remote", ACT_AS_GRANT_SECRET: SECRET });
  await assert.rejects(grantFor(alice, req), /must be local or console/);
});
