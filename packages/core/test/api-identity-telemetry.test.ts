// T2 (graffiticode docs/i4-rollout-plan.md §2): the frontends' evidence for
// the api's attestation telemetry. Every server-side api request carries
// `User-Agent: graffiticode-app-<service>/<release>`, and each request about to
// go without an identity while attestation is on writes one `no-token` event
// first, with nothing buffered.
import { test, beforeEach, after, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { configFromEnv, setCoreConfig, apiAgentService, apiAgentRelease } from "../src/config.js";
import { setIdentityTokenProvider } from "../src/identity-token.js";
import { apiRouteClass, apiUserAgent, withApiIdentity, resetApiIdentityCache, CALLER_IDENTITY_HEADER } from "../src/lib/api-identity.js";
import { getCommand, getApiModel, postCommand, recompileTask, getDataForVerification, getData, postTask, compileThroughConnection } from "../src/lib/task-api.js";
import { postApiCompile, getApiTask } from "../src/lib/api.js";
import { createPublication } from "../src/lib/publications.js";
import { attestedData, attestedCompile, attestedSign, attestedFormRedirect } from "../src/lib/attested-view.js";
import { getLanguageServerDoc, clearLanguageServerCache } from "../src/lib/language-server-client.js";

const ENV = { K_SERVICE: "mcp-service", GC_RELEASE: "rmxtest01-abc123" };
const config = (env: Record<string, string> = {}) =>
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: "https://api.example.test", ...ENV, ...env }));
const failingProvider = () => setIdentityTokenProvider(async () => { throw new Error("no metadata server"); });
const workingProvider = () => setIdentityTokenProvider(async () => "id-token");

// Captures the structured events (console.log) and the rate-limited message
// (console.error) separately.
const capture = () => {
  const events: any[] = [];
  const messages: unknown[][] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]);
        if (parsed?.event === "api-identity") return void events.push(parsed);
      } catch { /* not ours */ }
    }
  };
  console.error = (...args: unknown[]) => { messages.push(args); };
  return { events, messages, restore: () => { console.log = log; console.error = error; } };
};

beforeEach(() => { resetApiIdentityCache(); workingProvider(); });
after(() => { setCoreConfig(null); setIdentityTokenProvider(null); });

test("the service is one of the four frontends' names, or unknown", () => {
  assert.equal(apiAgentService("console"), "console");
  assert.equal(apiAgentService("app"), "app");
  assert.equal(apiAgentService("mcp-service"), "mcp");
  assert.equal(apiAgentService("openapi-service"), "openapi");
  for (const other of [undefined, "", "mcp", "Console", "console ", "l0179r", "toString", "__proto__"]) {
    assert.equal(apiAgentService(other), "unknown", String(other));
  }
});

test("the release is kept only as a plain token", () => {
  assert.equal(apiAgentRelease("rmxi7506x-2a8114"), "rmxi7506x-2a8114");
  for (const bad of [undefined, "", "a b", "x/y", "a\nb", "a;b", "x".repeat(65), "é"]) {
    assert.equal(apiAgentRelease(bad), "unknown", JSON.stringify(bad));
  }
});

test("User-Agent: graffiticode-app-<service>/<release>, attested or not", async () => {
  config();
  assert.equal(apiUserAgent(), "graffiticode-app-mcp/rmxtest01-abc123");
  assert.equal((await withApiIdentity())["User-Agent"], "graffiticode-app-mcp/rmxtest01-abc123");
  config({ GC_API_ATTESTATION: "on" });
  const headers = await withApiIdentity({ authorization: "user", "user-agent": "forged/1" });
  assert.deepEqual(headers, { authorization: "user", "User-Agent": "graffiticode-app-mcp/rmxtest01-abc123", [CALLER_IDENTITY_HEADER]: "id-token" });
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: "https://api.example.test" }));
  assert.equal(apiUserAgent(), "graffiticode-app-unknown/unknown");
});

test("in a browser: no User-Agent and no identity are added", async () => {
  config({ GC_API_ATTESTATION: "on" });
  (globalThis as any).window = {};
  try {
    assert.deepEqual(await withApiIdentity({ authorization: "user", "User-Agent": "kept" }), { authorization: "user", "User-Agent": "kept" });
  } finally {
    delete (globalThis as any).window;
  }
});

test("route classes are fixed, from the first path segment only", () => {
  const cases: Array<[string | undefined, string]> = [
    ["/data?id=abc123&access_token=secret", "data"],
    ["https://api.example.test/data?id=abc", "data"],
    ["/compile", "compile"],
    ["/preview/sign", "sign"],
    ["/preview/other", "other"],
    ["/form?lang=0179&id=abc", "form"],
    ["/command", "command"],
    ["/command/cmd-123", "command"],
    ["/task?id=abc", "task"],
    ["/tasks", "task"],
    ["/model?id=abc", "other"],
    ["/publications", "other"],
    ["/L0179/template.gc", "other"],
    ["/dataset", "other"],
    ["", "other"],
    [undefined, "other"],
    ["/../data", "data"],
  ];
  for (const [path, expected] of cases) assert.equal(apiRouteClass(path), expected, String(path));
});

test("each request sent without a token writes one event, before it is dispatched", async () => {
  config({ GC_API_ATTESTATION: "on" });
  failingProvider();
  const cap = capture();
  const originalFetch = globalThis.fetch;
  const atDispatch: number[] = [];
  globalThis.fetch = (async () => {
    // The event for this request is already written when it is sent.
    atDispatch.push(cap.events.length);
    return new Response(JSON.stringify({ status: "success", data: {} }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const N = 5;
    for (let i = 0; i < N; i++) await getDataForVerification({ authToken: "user-token", id: `task-${i}` });
    assert.equal(cap.events.length, N);
    assert.deepEqual(atDispatch, [1, 2, 3, 4, 5]);
  } finally {
    globalThis.fetch = originalFetch;
    cap.restore();
  }
  for (const e of cap.events) {
    assert.deepEqual(e, { severity: "WARNING", event: "api-identity", outcome: "no-token", service: "mcp", route: "data" });
  }
  // The rate-limited message is separate, and once a minute.
  assert.equal(cap.messages.length, 1);
});

test("regression: events need no timer, flush or shutdown, and survive the rate limit", async () => {
  config({ GC_API_ATTESTATION: "on" });
  failingProvider();
  const signals = ["beforeExit", "exit", "SIGTERM", "SIGINT"] as const;
  const listenersBefore = signals.map(s => process.listenerCount(s));
  // Frozen clock: no timer runs and no time passes, so the rate-limited message
  // stays suppressed after its first line.
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "setImmediate", "Date"], now: 1_000_000 });
  const cap = capture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    await getDataForVerification({ authToken: "t", id: "a" });
    await attestedData({ query: { id: "a" }, authorization: "t" });
    await attestedCompile({ rawBody: JSON.stringify({ id: "a", data: {} }), contentType: "application/json", authorization: "t" });
    await attestedSign({ rawBody: JSON.stringify({ activity: { type: "x", data: {} } }), contentType: "application/json", authorization: "t" });
    // Observed immediately: nothing waits for a timer or a flush.
    assert.deepEqual(cap.events.map(e => e.route), ["data", "data", "compile", "sign"]);
    assert.equal(cap.messages.length, 1, "the rate-limited message stays suppressed");
  } finally {
    globalThis.fetch = originalFetch;
    cap.restore();
    mock.timers.reset();
  }
  assert.deepEqual(signals.map(s => process.listenerCount(s)), listenersBefore, "no shutdown handler is installed");
});

test("a request with an identity, or with attestation off, writes no event", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const cap = capture();
  try {
    config({ GC_API_ATTESTATION: "on" });
    await getDataForVerification({ authToken: "t", id: "a" });
    config();
    failingProvider();
    await getDataForVerification({ authToken: "t", id: "a" });
  } finally {
    globalThis.fetch = originalFetch;
    cap.restore();
  }
  assert.deepEqual(cap.events, []);
});

test("an event never carries the path, its ids or its query", async () => {
  config({ GC_API_ATTESTATION: "on" });
  failingProvider();
  const cap = capture();
  try {
    await withApiIdentity({ authorization: "user-secret" }, { path: "/data?id=TASKID42&access_token=TOKENX&connection=CONNY" });
    await withApiIdentity(undefined, { path: "/command/CMDID99" });
    await withApiIdentity(undefined, { path: "https://api.example.test/L0179/template.gc?_cb=123" });
  } finally {
    cap.restore();
  }
  const text = JSON.stringify(cap.events);
  for (const leaked of ["TASKID42", "TOKENX", "CONNY", "CMDID99", "L0179", "template", "user-secret", "?", "/"]) {
    assert.ok(!text.includes(leaked), leaked);
  }
  assert.deepEqual(cap.events.map(e => e.route), ["data", "command", "other"]);
});

// A local api that records each request's path, User-Agent and identity, and
// how many no-token events had been written when it arrived.
const withApi = async (run: (base: string, seen: Array<{ path: string; agent: unknown; identity: unknown; eventsSoFar: number }>, cap: ReturnType<typeof capture>) => Promise<void>) => {
  const seen: Array<{ path: string; agent: unknown; identity: unknown; eventsSoFar: number }> = [];
  const cap = capture();
  const server = createServer((req, res) => {
    seen.push({ path: (req.url ?? "").split("?")[0], agent: req.headers["user-agent"], identity: req.headers["x-caller-identity"], eventsSoFar: cap.events.length });
    if ((req.url ?? "").startsWith("/form")) {
      res.writeHead(302, { location: `${base}/L0179/form?url=${encodeURIComponent(`${base}/data?id=t1`)}` });
      return void res.end();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "success", data: { id: "t2", publicationId: "p1" } }));
  });
  let base = "";
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await run(base, seen, cap);
  } finally {
    cap.restore();
    await new Promise(resolve => server.close(resolve));
  }
};

// Every core api call path, through bent and through fetch.
const callEveryPath = async () => {
  const ignore = () => {};
  await postCommand({ authToken: "u", id: "t1", connectionId: "c1", idempotencyKey: "k1" }).catch(ignore);
  await getCommand({ authToken: "u", statusUrl: "/command/x" }).catch(ignore);
  await recompileTask({ authToken: "u", id: "t1" }).catch(ignore);
  await getDataForVerification({ authToken: "u", id: "t1" }).catch(ignore);
  await getApiModel({ authToken: "u", id: "t1" }).catch(ignore);
  await getData({ authToken: "u", id: "t1" }).catch(ignore);
  await postTask({ auth: { token: "u" }, task: { lang: "0002", code: {} }, ephemeral: false, isPublic: false }).catch(ignore);
  await compileThroughConnection({ authToken: "u", id: "t1", connectionId: "c1", idempotencyKey: "k2" }).catch(ignore);
  await postApiCompile({ accessToken: "u", id: "t1", data: {} }).catch(ignore);
  await getApiTask({ auth: { token: "u" }, id: "t1" }).catch(ignore);
  await createPublication({ authToken: "u", taskId: "t1", connectionId: "c1" }).catch(ignore);
  await attestedData({ query: { id: "t1" }, authorization: "u" }).catch(ignore);
  await attestedCompile({ rawBody: JSON.stringify({ id: "t1", data: {} }), contentType: "application/json", authorization: "u" }).catch(ignore);
  await attestedSign({ rawBody: JSON.stringify({ activity: { type: "x", data: {} } }), contentType: "application/json", authorization: "u" }).catch(ignore);
  await attestedFormRedirect({ query: { id: "t1", lang: "0179" }, consoleUrl: "https://console.example.test", authorization: "u" }).catch(ignore);
  clearLanguageServerCache();
  await getLanguageServerDoc("0002").catch(ignore);
  clearLanguageServerCache();
};

const EXPECTED_PATHS = ["/command", "/command/x", "/data", "/data", "/model", "/data", "/task", "/compile", "/compile", "/task", "/publications", "/data", "/compile", "/preview/sign", "/form"];

test("every core call path sends the User-Agent, attested or not", async () => {
  for (const attestation of ["on", ""]) {
    await withApi(async (base, seen) => {
      setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: base, GC_API_ATTESTATION: attestation, ...ENV }));
      await callEveryPath();
      const core = seen.filter(r => !r.path.startsWith("/L0002/"));
      // With attestation off the form relay redirects to the api's /form
      // itself, without a request of its own (#191).
      assert.deepEqual(core.map(r => r.path), attestation === "on" ? EXPECTED_PATHS : EXPECTED_PATHS.filter(p => p !== "/form"), attestation);
      assert.ok(seen.some(r => r.path.startsWith("/L0002/")), "the language-server client reached the api");
      for (const r of seen) {
        assert.equal(r.agent, "graffiticode-app-mcp/rmxtest01-abc123", `${attestation} ${r.path}`);
        assert.equal(r.identity, attestation === "on" ? "id-token" : undefined, `${attestation} ${r.path}`);
      }
    });
  }
});

test("every core call path, failing to mint, writes its event before the api sees the request", async () => {
  await withApi(async (base, seen, cap) => {
    setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: base, GC_API_ATTESTATION: "on", ...ENV }));
    failingProvider();
    await callEveryPath();
    assert.equal(cap.events.length, seen.length, "one event per request");
    // Requests can run concurrently (the language-server client fetches two
    // files at once), so the i-th request to arrive finds at least i + 1 events.
    seen.forEach((r, i) => assert.ok(r.eventsSoFar >= i + 1, `${r.path}: its event came first`));
    const classes = seen.map(r => apiRouteClass(r.path));
    assert.deepEqual(cap.events.map(e => e.route).sort(), classes.sort());
    for (const r of seen) assert.equal(r.identity, undefined);
  });
});

// The console's, app's and mcp's own api clients call withApiIdentity
// directly. Each call names the path it is for, so its event has a route.
test("every withApiIdentity call in the frontends names its path", () => {
  const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === ".next" || name === "test" || name === "tests") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(full);
    }
  };
  for (const pkg of ["core", "console", "app", "mcp-server", "openapi-server"]) {
    try { walk(join(packages, pkg, "src")); } catch { /* package without src */ }
  }
  const calls: string[] = [];
  for (const file of files) {
    if (file.endsWith(join("lib", "api-identity.ts"))) continue;
    const source = readFileSync(file, "utf8");
    let at = source.indexOf("withApiIdentity(");
    while (at !== -1) {
      // The call's arguments, to its matching parenthesis.
      let depth = 0;
      let end = at + "withApiIdentity".length;
      for (; end < source.length; end++) {
        if (source[end] === "(") depth++;
        else if (source[end] === ")" && --depth === 0) break;
      }
      const call = source.slice(at, end + 1);
      calls.push(call);
      assert.match(call, /\{\s*path\b/, `${file}: ${call.slice(0, 120)}`);
      at = source.indexOf("withApiIdentity(", end);
    }
  }
  assert.ok(calls.length >= 20, `found ${calls.length} calls`);
});
