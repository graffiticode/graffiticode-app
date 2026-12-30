// B1 correlation (lib/relay-correlation.ts, attested-view.ts `correlation`):
// one attempt is one HTTP request to the api's origin, with its own key and
// one relay-attempt line; redirects are never followed on the correlated data
// path; the key reaches no other origin; and without `correlation` nothing
// changes. Against loopback fake apis.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { configFromEnv, setCoreConfig } from "../src/config.js";
import { setIdentityTokenProvider } from "../src/identity-token.js";
import { resetApiIdentityCache } from "../src/lib/api-identity.js";
import { attestedData, attestedFormRedirect } from "../src/lib/attested-view.js";
import { ATTEMPT_ID_HEADER, correlatedApiFetch, newCorrelationKey, setCorrelationForTest } from "../src/lib/relay-correlation.js";

const KEY_RE = /^[A-Za-z0-9_-]{22}$/;
const API_REQUEST_ID = "0b6f6a1e-6f1c-4c5e-9a43-3a5e1c8d2f10";
const LANG_FORM = "https://l0176.example.test/form";

type Seen = { server: string; path: string; attempt?: string; identity?: string; headers: Record<string, string | string[] | undefined> };
let seen: Seen[] = [];
let lines: any[] = [];
let handle: (req: IncomingMessage, res: ServerResponse, host: string) => void = () => {};
let apiServer: Server;
let otherServer: Server;
let api = "";
let other = "";

const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
};
const record = (server: string) => (req: IncomingMessage) => {
  const url = new URL(req.url ?? "/", "http://placeholder");
  seen.push({ server, path: url.pathname, attempt: req.headers["x-graffiticode-attempt-id"] as string | undefined, identity: req.headers["x-caller-identity"] as string | undefined, headers: { ...req.headers } });
};

before(async () => {
  apiServer = createServer((req, res) => { record("api")(req); handle(req, res, `http://${req.headers.host}`); });
  otherServer = createServer((req, res) => { record("other")(req); res.writeHead(200, { "Content-Type": "application/json" }).end("{\"other\":true}"); });
  api = await listen(apiServer);
  other = await listen(otherServer);
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, GC_API_ATTESTATION: "on" } as unknown as NodeJS.ProcessEnv));
});

after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  setCorrelationForTest();
  apiServer.closeAllConnections();
  await new Promise<void>(resolve => apiServer.close(() => resolve()));
  await new Promise<void>(resolve => otherServer.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  lines = [];
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => "console-id-token");
  setCorrelationForTest({ log: line => lines.push(JSON.parse(line)) });
  handle = (_req, res) => res.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": API_REQUEST_ID }).end("{\"status\":\"success\",\"data\":{}}");
});

const R = "RelayKeyRelayKeyRelay0";

test("keys are 22 base64url characters, fresh each time", () => {
  const keys = new Set(Array.from({ length: 50 }, () => newCorrelationKey()));
  assert.equal(keys.size, 50);
  for (const k of keys) assert.match(k as string, KEY_RE);
});

test("data: one attempt with its own key, joined to the api's request id, relayed as before", async () => {
  const answer = await attestedData({ query: { id: "task-1" }, authorization: "Bearer user", correlation: { relay: R } });
  assert.equal(answer.status, 200);
  assert.equal(answer.body, "{\"status\":\"success\",\"data\":{}}");
  assert.equal(seen.length, 1);
  assert.match(seen[0].attempt ?? "", KEY_RE);
  assert.equal(seen[0].identity, "console-id-token");
  assert.deepEqual(lines, [{ event: "relay-attempt", relay: R, attempt: seen[0].attempt, route: "data", identity: "attached", apiRequestId: API_REQUEST_ID, status: "2xx", outcome: "relayed" }]);
  await attestedData({ query: { id: "task-1" }, correlation: { relay: R } });
  assert.notEqual(seen[1].attempt, seen[0].attempt, "each attempt has its own key");
});

test("form: the api's expected redirect is relayed and rewritten as before; the key is in no Location", async () => {
  handle = (req, res, host) => {
    const url = new URL(req.url ?? "/", host);
    const data = `${host}/data?${new URLSearchParams({ id: url.searchParams.get("id") ?? "" })}`;
    res.writeHead(302, { Location: `${LANG_FORM}?${new URLSearchParams({ id: url.searchParams.get("id") ?? "", url: data })}`, "X-Request-Id": API_REQUEST_ID }).end();
  };
  const answer = await attestedFormRedirect({ query: { id: "task-1", lang: "0176" }, consoleUrl: "https://console.example.test", correlation: { relay: R } });
  assert.equal(answer.status, 302);
  const location = new URL(answer.headers.Location);
  assert.equal(`${location.origin}${location.pathname}`, LANG_FORM);
  assert.equal(new URL(location.searchParams.get("url") ?? "").pathname, "/api/view/data");
  assert.equal(seen.length, 1);
  assert.ok(!answer.headers.Location.includes(seen[0].attempt as string));
  assert.deepEqual(lines, [{ event: "relay-attempt", relay: R, attempt: seen[0].attempt, route: "form", identity: "attached", apiRequestId: API_REQUEST_ID, status: "3xx", outcome: "relayed" }]);
});

for (const where of ["same-origin", "foreign-origin"] as const) {
  test(`data: an api redirect (${where}) is refused, never followed, and the key reaches no other origin`, async () => {
    handle = (_req, res, host) => res.writeHead(302, { Location: where === "same-origin" ? `${host}/elsewhere` : `${other}/data`, "X-Request-Id": API_REQUEST_ID }).end();
    const answer = await attestedData({ query: { id: "task-1" }, correlation: { relay: R } });
    assert.equal(answer.status, 502);
    assert.match(answer.body, /redirect/);
    assert.deepEqual(seen.map(s => `${s.server}${s.path}`), ["api/data"], "one request, to the api only");
    assert.deepEqual(lines, [{ event: "relay-attempt", relay: R, attempt: seen[0].attempt, route: "data", identity: "attached", apiRequestId: API_REQUEST_ID, status: "3xx", outcome: "redirect-refused" }]);
  });
}

test("not opted in: the data relay still follows a same-origin redirect, sends no key and writes no line", async () => {
  handle = (req, res, host) => {
    if (new URL(req.url ?? "/", host).pathname === "/data") res.writeHead(302, { Location: `${host}/moved` }).end();
    else res.writeHead(200, { "Content-Type": "application/json" }).end("{\"moved\":true}");
  };
  const answer = await attestedData({ query: { id: "task-1" } });
  assert.equal(answer.status, 200);
  assert.equal(answer.body, "{\"moved\":true}");
  assert.deepEqual(seen.map(s => s.path), ["/data", "/moved"]);
  assert.ok(seen.every(s => s.attempt === undefined && !Object.keys(s.headers).some(h => /graffiticode-(attempt|relay)/.test(h))));
  assert.deepEqual(lines, []);
  await attestedFormRedirect({ query: { id: "task-1" }, consoleUrl: "https://console.example.test" }).catch(() => null);
  assert.ok(seen.every(s => s.attempt === undefined));
  assert.deepEqual(lines, []);
});

test("a request for any origin but the api's is refused before it is sent", async () => {
  const answer = await correlatedApiFetch({ url: `${other}/data`, headers: {}, route: "data", correlation: { relay: R }, expectRedirect: false });
  assert.equal(answer.kind, "origin-refused");
  assert.equal(seen.length, 0);
  for (const bad of ["not a url", `${api.replace("http:", "https:")}/data`, `${api}0/data`]) {
    assert.equal((await correlatedApiFetch({ url: bad, headers: {}, route: "data", correlation: { relay: R }, expectRedirect: false })).kind, "origin-refused");
  }
  assert.equal(seen.length, 0);
  assert.ok(lines.every(l => l.outcome === "origin-refused" && l.apiRequestId === "none" && l.status === "none"));
});

test("an api refusal is relayed as it gave it, and recorded api-refused", async () => {
  for (const code of [403, 503]) {
    lines = [];
    handle = (_req, res) => res.writeHead(code, { "Content-Type": "application/json", "X-Request-Id": API_REQUEST_ID, "Retry-After": "5" }).end("{\"status\":\"error\"}");
    const answer = await attestedData({ query: { id: "task-1" }, correlation: { relay: R } });
    assert.equal(answer.status, code);
    assert.equal(answer.body, "{\"status\":\"error\"}");
    assert.equal(answer.headers["Retry-After"], "5");
    assert.deepEqual(lines.map(l => [l.status, l.outcome]), [[`${String(code)[0]}xx`, "api-refused"]]);
  }
});

test("a connection the api drops is recorded network and thrown, after one request: no retry", async () => {
  handle = (req) => req.socket.destroy();
  await assert.rejects(attestedData({ query: { id: "task-1" }, correlation: { relay: R } }));
  assert.equal(seen.length, 1);
  assert.deepEqual(lines.map(l => [l.apiRequestId, l.status, l.outcome]), [["none", "none", "network"]]);
});

test("a truncated body is recorded body-failed and thrown", async () => {
  handle = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100", "X-Request-Id": API_REQUEST_ID });
    res.write("{\"partial\":");
    setTimeout(() => res.socket?.destroy(), 20);
  };
  await assert.rejects(attestedData({ query: { id: "task-1" }, correlation: { relay: R } }));
  assert.deepEqual(lines.map(l => [l.apiRequestId, l.status, l.outcome]), [[API_REQUEST_ID, "2xx", "body-failed"]]);
});

test("a timeout is recorded timeout", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new DOMException("timed out", "TimeoutError"); };
  try {
    await assert.rejects(attestedData({ query: { id: "task-1" }, correlation: { relay: R } }));
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(lines.map(l => l.outcome), ["timeout"]);
});

test("the api's request id is a UUID, or a label", async () => {
  for (const [given, label] of [[undefined, "none"], ["not-a-uuid", "malformed"], [API_REQUEST_ID.toUpperCase(), "malformed"]] as const) {
    lines = [];
    handle = (_req, res) => res.writeHead(200, given ? { "X-Request-Id": given } : {}).end("{}");
    await attestedData({ query: { id: "task-1" }, correlation: { relay: R } });
    assert.equal(lines[0].apiRequestId, label);
  }
});

test("no key can be made: no key is sent, the labels say none, and the request still goes", async () => {
  setCorrelationForTest({ random: () => { throw new Error("no entropy"); }, log: line => lines.push(JSON.parse(line)) });
  assert.equal(newCorrelationKey(), null);
  const answer = await attestedData({ query: { id: "task-1" }, correlation: { relay: null } });
  assert.equal(answer.status, 200);
  assert.equal(seen[0].attempt, undefined);
  assert.deepEqual(lines.map(l => [l.relay, l.attempt, l.outcome]), [["none", "none", "relayed"]]);
});

test("no identity token: the attempt line says absent, and the existing no-token line is unchanged", async () => {
  setIdentityTokenProvider(async () => { throw new Error("metadata unreachable"); });
  // The no-token event is a console.log line (api-identity.ts logNoToken).
  const warnings: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (line: string) => { warnings.push(line); };
  console.error = () => {};
  try {
    await attestedData({ query: { id: "task-1" }, correlation: { relay: R } });
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.equal(seen[0].identity, undefined);
  assert.deepEqual(lines.map(l => l.identity), ["absent"]);
  assert.ok(warnings.some(w => /"event":"api-identity".*"outcome":"no-token"/.test(w)), "the omission line is still written");
  assert.ok(warnings.every(w => !/relay|attempt/.test(w)), "and it carries no correlation key");
});

test("a logging failure is never the request's failure", async () => {
  setCorrelationForTest({ log: () => { throw new Error("log down"); } });
  await assert.doesNotReject(attestedData({ query: { id: "task-1" }, correlation: { relay: R } }));
  const answer = await attestedData({ query: { id: "task-1" }, correlation: { relay: R } }).catch(() => null);
  assert.equal(answer?.status, 200);
});

test("the attempt header is set by the relay, whatever the caller's headers say", async () => {
  await correlatedApiFetch({ url: `${api}/data?id=x`, headers: { [ATTEMPT_ID_HEADER]: "ForgedForgedForgedForg", "x-graffiticode-attempt-id": "AlsoForgedAlsoForgedAl" }, route: "data", correlation: { relay: R }, expectRedirect: false });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].attempt, lines[0].attempt);
  assert.match(seen[0].attempt ?? "", KEY_RE);
  assert.ok(!/Forged/.test(seen[0].attempt ?? ""));
});
