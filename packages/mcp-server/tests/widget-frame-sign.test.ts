/**
 * I6: a framed L0176 preview's signing goes through this server, attested.
 *
 * The framed page (`/form?source=parent`) holds no credential, and a strict api
 * system-signs only a request carrying a frontend server's identity. So the
 * page's Form asks the widget (`preview-sign`), the widget calls the app-only
 * `sign_preview` tool through the host's bridge, and the tool signs through
 * core's attestedSign: the api's stateless POST /preview/sign with this
 * server's X-Caller-Identity.
 *
 * Driven for real: the renderer in jsdom (as widget-frame.test.ts), its host
 * bridge's callTool wired to the real tool handler (handleSignPreview), core's
 * attestedSign, and a fake api over HTTP that answers /preview/sign as the
 * strict api does: signed only for a request with a service identity.
 */
import assert from "node:assert/strict";
import test, { after, afterEach, before, mock } from "node:test";
import { createServer, type Server } from "node:http";
import { JSDOM } from "jsdom";

const L0176 = "https://l0176.graffiticode.org";
// Server-side modules first, before jsdom's globals exist: core reads a global
// `window` as "in a browser" (no server configuration, no service identity),
// which the tool, a server module, never is in production.
const { handleSignPreview } = await import("../src/tools.ts");
const { configFromEnv, setCoreConfig } = await import("@graffiticode-app/core/config");
const { setIdentityTokenProvider } = await import("@graffiticode-app/core/identity-token");
const { resetApiIdentityCache } = await import("@graffiticode-app/core/lib/api-identity");
/** Runs server-side code as the server: without the jsdom globals (counted, so overlapping calls restore once). */
let serverDepth = 0;
let savedWindow: unknown;
async function asServer<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as unknown as Record<string, unknown>;
  if (serverDepth++ === 0) {
    savedWindow = g.window;
    delete g.window;
  }
  try {
    return await fn();
  } finally {
    if (--serverDepth === 0) g.window = savedWindow;
  }
}
const dom = new JSDOM(`<!doctype html><html><body><div id="content"></div></body></html>`, {
  url: "https://mcp-app-0123.web-sandbox.oaiusercontent.com/",
  pretendToBeVisual: true,
});
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.ResizeObserver = class { observe() {} disconnect() {} };
g.__MCP_ORIGIN__ = "https://mcp.graffiticode.org";
g.__NATIVE__ = ["L0176", "L0180"];
g.__FRAMED__ = [{ id: "L0176", origin: L0176 }];

const { startRenderer } = await import("../src/widget/browser/renderer.ts");

// --- the strict fake api ---
let server: Server;
let api = "";
const calls: { identity?: string; authorization?: string; body: any }[] = [];
// How long the fake api takes to answer. FAKE_API_DELAY_MS slows every test
// (a slow builder); a test may set it for itself (reset after each test).
const DEFAULT_API_DELAY_MS = Number(process.env.FAKE_API_DELAY_MS ?? 0);
let apiDelayMs = DEFAULT_API_DELAY_MS;
before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url !== "/preview/sign" || req.method !== "POST") return res.writeHead(404).end();
      const identity = req.headers["x-caller-identity"] as string | undefined;
      const body = JSON.parse(raw);
      setTimeout(() => {
      calls.push({ identity, authorization: req.headers.authorization, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      // Strict: the system session only for a request with a service identity.
      res.end(JSON.stringify(identity
        ? { request: { signed: true, activity: body.activity.data } }
        : { signing: { unsigned: "no-system-session", message: "This preview couldn't be signed." } }));
      }, apiDelayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const a = server.address();
  api = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
});
after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const attest = (on: boolean) => asServer(async () => {
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, ...(on ? { GC_API_ATTESTATION: "on" } : {}) } as unknown as NodeJS.ProcessEnv));
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => "mcp-id-token");
});

// --- the widget, its host bridge wired to the real tool ---
type Auth = { type: "firebase"; token: string; source?: "oauth" | "raw" } | { type: "freePlan"; sessionId: string };
function fakeHost(auth: Auth, { canCall = true } = {}) {
  let cb: ((r: unknown) => void) | undefined;
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  const adapter: Record<string, unknown> = {
    onToolResult(f: (r: unknown) => void) { cb = f; },
    onTheme() {},
    async connect() {},
    openLink() {},
    notifyHeight() {},
  };
  if (canCall) {
    adapter.callTool = (name: string, args: Record<string, unknown>) => {
      toolCalls.push({ name, args });
      assert.equal(name, "sign_preview");
      return track(asServer(() => handleSignPreview({ auth } as never, args as never)));
    };
  }
  return { adapter, deliver: (r: unknown) => cb?.(r), toolCalls };
}

const ENVELOPE = { data: { type: "questions", data: { questions: [{ response_id: "r1", type: "orderlist", stimulus: "Order them" }] } }, errors: [] };
const RESULT = {
  structuredContent: { item_id: "vBSsho", status: "ready", language: "L0176", name: "Presidents", view_url: "https://app.graffiticode.org/form/vBSsho" },
  meta: { graffiticode: { frame_url: `${L0176}/form?source=parent`, data: ENVELOPE } },
};

const body = () => dom.window.document.body;
const frame = () => body().querySelector("iframe") as HTMLIFrameElement | null;

function start(auth: Auth = { type: "firebase", token: "user-id-token", source: "oauth" }, opts?: { canCall?: boolean }) {
  body().innerHTML = `<div id="content"></div>`;
  const host = fakeHost(auth, opts);
  startRenderer(host.adapter as never);
  host.deliver(RESULT);
  const sent: { message: any; targetOrigin: string }[] = [];
  (frame()!.contentWindow as unknown as { postMessage: unknown }).postMessage = (message: any, targetOrigin: string) =>
    sent.push({ message, targetOrigin });
  // Learnosity came up: no deadline left running past the test.
  post({ type: "preview-ready" });
  return { host, sent };
}

function post(data: unknown, { origin = L0176, source = frame()?.contentWindow }: { origin?: string; source?: unknown } = {}) {
  dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data, origin, source: source as never }));
}
// Every tool call the widget has started and not yet seen answered (each ends
// only after the fake api has answered it). A test waits for exactly these, not
// for a fixed time: on a slow machine a fixed wait ends with calls still in
// flight, which then land in the next test's `calls` (2026-12-10, Cloud Build).
const inflight = new Set<Promise<unknown>>();
function track<T>(p: Promise<T>): Promise<T> {
  inflight.add(p);
  const done = () => { inflight.delete(p); };
  p.then(done, done);
  return p;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
/** Waits until no tool call is in flight, and the widget has handled every answer. */
async function settle() {
  await tick();
  while (inflight.size) {
    await Promise.allSettled([...inflight]);
    await tick();
  }
}
// Each test starts with nothing in flight and nothing recorded.
afterEach(async () => {
  await settle();
  calls.length = 0;
  apiDelayMs = DEFAULT_API_DELAY_MS;
});
const ACTIVITY = { type: "questions", data: { questions: [{ response_id: "r1", stimulus: "7 + 5" }] }, request: "stale-request-dropped" };

test("strict: the framed Form's activity is signed through the server, attested, with the user's token", async () => {
  await attest(true);
  calls.length = 0;
  const { host, sent } = start();
  post({ type: "preview-sign", nonce: "n1", activity: ACTIVITY });
  await settle();
  assert.deepEqual(host.toolCalls, [{ name: "sign_preview", args: { activity: { type: "questions", data: ACTIVITY.data } } }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].identity, "mcp-id-token", "the server's identity, never the browser's");
  assert.equal(calls[0].authorization, "user-id-token");
  assert.deepEqual(calls[0].body, { activity: { type: "questions", data: ACTIVITY.data } }, "only { type, data }");
  assert.deepEqual(sent, [{
    targetOrigin: L0176,
    message: { type: "preview-signed", nonce: "n1", result: { status: 200, body: { request: { signed: true, activity: ACTIVITY.data } } } },
  }]);
});

test("a free-plan caller's activity is signed too, with no user token", async () => {
  await attest(true);
  calls.length = 0;
  const { sent } = start({ type: "freePlan", sessionId: "s-1" });
  post({ type: "preview-sign", nonce: "n2", activity: ACTIVITY });
  await settle();
  assert.equal(calls[0].identity, "mcp-id-token");
  assert.equal(calls[0].authorization, undefined);
  assert.equal(sent[0].message.result.body.request.signed, true);
});

test("strict, without the server's attestation: the same request comes back unsigned", async () => {
  await attest(false);
  calls.length = 0;
  const { sent } = start();
  post({ type: "preview-sign", nonce: "n3", activity: ACTIVITY });
  await settle();
  assert.equal(calls[0].identity, undefined);
  assert.equal(sent[0].message.result.body.signing.unsigned, "no-system-session");
});

test("the channel stays open after preview-ready: a stale request is signed again later", async () => {
  await attest(true);
  calls.length = 0;
  const { sent } = start(); // start() reports preview-ready
  post({ type: "preview-sign", nonce: "later", activity: ACTIVITY });
  await settle();
  assert.equal(sent.at(-1)?.message.nonce, "later");
  assert.equal(sent.at(-1)?.message.result.status, 200);
});

test("a request from another origin or window, or without a usable nonce, is ignored", async () => {
  await attest(true);
  calls.length = 0;
  const { host, sent } = start();
  post({ type: "preview-sign", nonce: "x", activity: ACTIVITY }, { origin: "https://evil.example" });
  post({ type: "preview-sign", nonce: "x", activity: ACTIVITY }, { source: dom.window });
  post({ type: "preview-sign", activity: ACTIVITY });
  post({ type: "preview-sign", nonce: "y".repeat(65), activity: ACTIVITY });
  await settle();
  assert.deepEqual(host.toolCalls, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(sent, []);
});

test("no tool bridge, a malformed activity, or past the per-frame cap: answered unsigned, the api never asked", async () => {
  await attest(true);
  calls.length = 0;
  const bare = start(undefined, { canCall: false });
  post({ type: "preview-sign", nonce: "a", activity: ACTIVITY });
  post({ type: "preview-sign", nonce: "b", activity: "not an object" });
  await settle();
  assert.deepEqual(bare.sent.map(s => s.message.result), [{ status: 0, body: null }, { status: 0, body: null }]);
  const capped = start();
  for (let i = 0; i < 17; i++) post({ type: "preview-sign", nonce: `c${i}`, activity: ACTIVITY });
  await settle();
  assert.equal(capped.host.toolCalls.length, 16);
  assert.deepEqual(capped.sent.find(s => s.message.nonce === "c16")?.message.result, { status: 0, body: null });
});

test("the tool itself: an activity must be an object, and one too large never reaches the api", async () => {
  await attest(true);
  calls.length = 0;
  await assert.rejects(asServer(() => handleSignPreview({ auth: { type: "freePlan", sessionId: "s" } } as never, { activity: [] } as never)), /activity must be an object/);
  const huge = await asServer(() => handleSignPreview({ auth: { type: "freePlan", sessionId: "s" } } as never, { activity: { type: "questions", data: "x".repeat(300 * 1024) } }));
  assert.equal(huge.status, 413);
  assert.deepEqual(calls, []);
  // An api-key caller's raw key is never sent to the api.
  await asServer(() => handleSignPreview({ auth: { type: "firebase", token: "raw-api-key", source: "raw" } } as never, { activity: { type: "questions", data: {} } }));
  assert.equal(calls[0].authorization, undefined);
});

// Regression (2026-12-10): with a fixed 50ms wait, a slow api left the per-frame
// cap test's calls in flight, and one landed in the next test's `calls` (its
// Authorization was the earlier user's). settle() must wait for them.
test("settle waits for every in-flight call, however slow the api", async () => {
  await attest(true);
  apiDelayMs = 120;
  const { host, sent } = start();
  for (let i = 0; i < 3; i++) post({ type: "preview-sign", nonce: `slow${i}`, activity: ACTIVITY });
  await settle();
  assert.equal(host.toolCalls.length, 3);
  assert.equal(calls.length, 3, "every call answered before settle returns");
  assert.deepEqual(calls.map(c => c.authorization), ["user-id-token", "user-id-token", "user-id-token"]);
  assert.deepEqual(sent.map(s => s.message.nonce).sort(), ["slow0", "slow1", "slow2"]);
  assert.equal(inflight.size, 0);
});

void mock;
