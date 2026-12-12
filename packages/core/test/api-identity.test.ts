// I4: the frontends' attestation to the api (lib/api-identity.ts).
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { configFromEnv, setCoreConfig } from "../src/config.js";
import { setIdentityTokenProvider } from "../src/identity-token.js";
import { apiIdentityHeaders, withApiIdentity, resetApiIdentityCache, CALLER_IDENTITY_HEADER } from "../src/lib/api-identity.js";
import { getCommand, getApiModel, postCommand, recompileTask, getDataForVerification } from "../src/lib/task-api.js";
import { postApiCompile } from "../src/lib/api.js";
import { getLanguageServerDoc, clearLanguageServerCache } from "../src/lib/language-server-client.js";

const config = (env: Record<string, string> = {}) => setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: "https://api.example.test", ...env }));
let minted: string[] = [];
const provider = (token = "id-token") => setIdentityTokenProvider(async audience => { minted.push(audience); return token; });

beforeEach(() => { resetApiIdentityCache(); minted = []; provider(); });
after(() => { setCoreConfig(null); setIdentityTokenProvider(null); });

test("off by default: no header, no token minted", async () => {
  config();
  assert.equal(configFromEnv({}).apiIdentity.enabled, false);
  assert.deepEqual(await apiIdentityHeaders(), {});
  assert.deepEqual(minted, []);
});

test("GC_API_ATTESTATION=on: X-Caller-Identity for urn:graffiticode:api", async () => {
  config({ GC_API_ATTESTATION: "on" });
  assert.deepEqual(await apiIdentityHeaders(), { [CALLER_IDENTITY_HEADER]: "id-token" });
  assert.deepEqual(minted, ["urn:graffiticode:api"]);
});

test("only the exact value 'on' enables it", async () => {
  for (const value of ["1", "true", "ON", "yes", ""]) assert.equal(configFromEnv({ GC_API_ATTESTATION: value }).apiIdentity.enabled, false, value);
});

test("the token is cached and concurrent requests share one mint", async () => {
  config({ GC_API_ATTESTATION: "on" });
  await Promise.all([apiIdentityHeaders(), apiIdentityHeaders(), apiIdentityHeaders()]);
  await apiIdentityHeaders();
  assert.equal(minted.length, 1);
});

test("no token: no header, never a throw, logged without the error's text", async () => {
  config({ GC_API_ATTESTATION: "on" });
  setIdentityTokenProvider(async () => { throw new Error("metadata says secret-ish things"); });
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    assert.deepEqual(await apiIdentityHeaders(), {});
    assert.deepEqual(await apiIdentityHeaders(), {});
  } finally {
    console.error = original;
  }
  assert.equal(logged.length, 1);
  assert.ok(!JSON.stringify(logged).includes("secret-ish"));
});

test("an empty token is no token", async () => {
  config({ GC_API_ATTESTATION: "on" });
  provider("");
  assert.deepEqual(await apiIdentityHeaders(), {});
});

test("withApiIdentity keeps the caller's headers and replaces any caller-set identity", async () => {
  config({ GC_API_ATTESTATION: "on" });
  assert.deepEqual(await withApiIdentity({ authorization: "user", "x-caller-identity": "forged" }), { authorization: "user", "User-Agent": "graffiticode-app-unknown/unknown", [CALLER_IDENTITY_HEADER]: "id-token" });
  config();
  assert.deepEqual(await withApiIdentity({ authorization: "user", "X-Caller-Identity": "forged" }), { authorization: "user", "User-Agent": "graffiticode-app-unknown/unknown" });
});

test("in a browser: no header, even when enabled", async () => {
  config({ GC_API_ATTESTATION: "on" });
  (globalThis as any).window = {};
  try {
    assert.deepEqual(await apiIdentityHeaders(), {});
  } finally {
    delete (globalThis as any).window;
  }
  assert.deepEqual(minted, []);
});

// A local api that records each request's headers.
const withApi = async (run: (base: string, seen: Array<{ path: string; headers: Record<string, any> }>) => Promise<void>) => {
  const { createServer } = await import("node:http");
  const seen: Array<{ path: string; headers: Record<string, any> }> = [];
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "success", data: { id: "t2" } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as any;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
};

test("api requests carry it, through bent and through fetch", async () => {
  await withApi(async (base, seen) => {
    setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: base, GC_API_ATTESTATION: "on" }));
    await postCommand({ authToken: "user-token", id: "t1", connectionId: "c1", idempotencyKey: "k1" });
    await getCommand({ authToken: "user-token", statusUrl: "/command/x" });
    await recompileTask({ authToken: "user-token", id: "t1" });
    await getDataForVerification({ authToken: "user-token", id: "t1" });
    await getApiModel({ authToken: "user-token", id: "t1" }).catch(() => {});
    await postApiCompile({ accessToken: "user-token", id: "t1", data: {} });
    assert.deepEqual(seen.map(r => r.path.split("?")[0]), ["/command", "/command/x", "/data", "/data", "/model", "/compile"]);
    for (const r of seen) assert.equal(r.headers["x-caller-identity"], "id-token", r.path);
  });
});

test("disabled: the same requests carry no identity", async () => {
  await withApi(async (base, seen) => {
    setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: base }));
    await getCommand({ authToken: "user-token", statusUrl: "/command/x" });
    await getDataForVerification({ authToken: "user-token", id: "t1" });
    assert.equal(seen.length, 2);
    for (const r of seen) assert.equal(r.headers["x-caller-identity"], undefined, r.path);
  });
  assert.deepEqual(minted, []);
});

test("a language-server doc from the api is attested; from a LANGUAGE_SERVER_BASE_URL override it isn't", async () => {
  await withApi(async (base, seen) => {
    setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: base, GC_API_ATTESTATION: "on" }));
    clearLanguageServerCache();
    await getLanguageServerDoc("0002").catch(() => {});
    // Another origin (the same test server, named differently).
    process.env.LANGUAGE_SERVER_BASE_URL = `${base.replace("127.0.0.1", "localhost")}/elsewhere`;
    try {
      clearLanguageServerCache();
      await getLanguageServerDoc("0002").catch(() => {});
    } finally {
      delete process.env.LANGUAGE_SERVER_BASE_URL;
      clearLanguageServerCache();
    }
    const api = seen.filter(r => r.path.startsWith("/L0002/"));
    const override = seen.filter(r => r.path.startsWith("/elsewhere/"));
    assert.ok(api.length > 0 && override.length > 0, JSON.stringify(seen.map(r => r.path)));
    for (const r of api) assert.equal(r.headers["x-caller-identity"], "id-token", r.path);
    for (const r of override) assert.equal(r.headers["x-caller-identity"], undefined, r.path);
  });
});
