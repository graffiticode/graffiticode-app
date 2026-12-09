// I4, review of graffiticode-app#186: a view through a connection renders when
// the api runs strict, through the console's attesting relay
// (lib/attested-view.ts), and doesn't when the browser reads the api itself.
//
// The fake api below answers as the strict api does (graffiticode
// packages/api/src/installation.js): with no X-Caller-Identity, a read through
// a connection is refused `caller-rejected` (every Policy call made for it is),
// and a public read is served. GET /form redirects to the language's form with
// the api's own /data as its `url`, as routes/form.js does.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage } from "node:http";
import { configFromEnv, setCoreConfig } from "../src/config.js";
import { setIdentityTokenProvider } from "../src/identity-token.js";
import { resetApiIdentityCache, CALLER_IDENTITY_HEADER } from "../src/lib/api-identity.js";
import { attestedData, attestedFormRedirect, readBounded, rewriteDataUrl, ATTESTED_VIEW_DATA_PATH } from "../src/lib/attested-view.js";

const CONSOLE = "https://console.example.test";
const LANG_FORM = "https://l0176.example.test/form";
let server: Server;
let api = "";
let seen: { path: string; query: URLSearchParams; identity: string | undefined; authorization: string | undefined }[] = [];
let redirectData: ((host: string) => string) | null = null;

const identityOf = (req: IncomingMessage) => req.headers[CALLER_IDENTITY_HEADER.toLowerCase()] as string | undefined;

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://placeholder");
    seen.push({ path: url.pathname, query: url.searchParams, identity: identityOf(req), authorization: req.headers.authorization });
    const identity = identityOf(req);
    if (identity !== undefined && identity !== "id-token") {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "error", error: { code: 401, message: "invalid caller identity" } }));
      return;
    }
    if (url.pathname === "/form") {
      const data = redirectData ? redirectData(req.headers.host ?? "") : `http://${req.headers.host}/data?${new URLSearchParams({ id: url.searchParams.get("id") ?? "", connection: url.searchParams.get("connection") ?? "", access_token: url.searchParams.get("access_token") ?? "" })}`;
      const target = new URLSearchParams({ id: url.searchParams.get("id") ?? "", url: data });
      res.writeHead(302, { Location: `${LANG_FORM}?${target}` }).end();
      return;
    }
    if (url.pathname === "/data") {
      if (url.searchParams.get("connection") && identity === undefined) {
        res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "error", error: { code: 403, reason: "caller-rejected", message: "a service identity is required" }, data: null }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "private, max-age=60" }).end(JSON.stringify({ status: "success", data: { item: url.searchParams.get("id") } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  api = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  await new Promise<void>(resolve => server.close(() => resolve()));
});

const config = (env: Record<string, string> = { GC_API_ATTESTATION: "on" }) =>
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, ...env }));

beforeEach(() => {
  seen = [];
  redirectData = null;
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => "id-token");
  config();
});

const view = { id: "task-1", lang: "0176", connection: "conn-1", access_token: "user-token", origin: CONSOLE };

// What a browser does with the iframe's URL: open the form, then load its `url`.
const dataUrlOf = (location: string) => new URL(new URL(location).searchParams.get("url") ?? "");

test("strict: a view through a connection, read by the browser from the api, is refused", async () => {
  const res = await fetch(`${api}/data?${new URLSearchParams({ id: "task-1", connection: "conn-1", access_token: "user-token" })}`);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.reason, "caller-rejected");
});

test("strict: through the relay, the same view renders, attested at every hop, with the user's token", async () => {
  const form = await attestedFormRedirect({ query: view, consoleUrl: CONSOLE });
  assert.equal(form.status, 302);
  const location = form.headers.Location;
  assert.ok(location.startsWith(`${LANG_FORM}?`), location);
  const data = dataUrlOf(location);
  // The View's data comes from the console, never from the api directly.
  assert.equal(`${data.origin}${data.pathname}`, `${CONSOLE}${ATTESTED_VIEW_DATA_PATH}`);
  // The token never goes into the relay's URL: the View sends it as Authorization.
  assert.deepEqual(Object.fromEntries(data.searchParams), { id: "task-1", connection: "conn-1" });
  // The View loads it (what pages/api/view/data.ts relays).
  const answer = await attestedData({ query: Object.fromEntries(data.searchParams), authorization: "user-token" });
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body).data, { item: "task-1" });
  assert.equal(answer.headers["Cache-Control"], "no-store");
  assert.deepEqual(seen.map(s => [s.path, s.identity]), [["/form", "id-token"], ["/data", "id-token"]]);
  assert.equal(seen[1].authorization, "user-token");
});

test("attestation off: the form relay is no relay: the api's own /form, same query, nothing fetched", async () => {
  config({});
  const form = await attestedFormRedirect({ query: { ...view, ignored: "x" }, consoleUrl: CONSOLE });
  assert.equal(form.status, 302);
  assert.equal(form.headers["Cache-Control"], "no-store");
  const target = new URL(form.headers.Location);
  assert.equal(`${target.origin}${target.pathname}`, `${api}/form`);
  assert.deepEqual(Object.fromEntries(target.searchParams), { id: "task-1", lang: "0176", connection: "conn-1", origin: CONSOLE, access_token: "user-token" });
  assert.equal(seen.length, 0);
  // Still refuses what it refused.
  assert.equal((await attestedFormRedirect({ query: { lang: "0176" }, consoleUrl: CONSOLE })).status, 400);
  assert.equal((await attestedFormRedirect({ query: { id: ["a", "b"] }, consoleUrl: CONSOLE })).status, 400);
});

test("attestation off: the browser's form is the api's, its data URL unrewritten, generations kept", async () => {
  config({});
  redirectData = host => `http://${host}/data?${new URLSearchParams({ id: "task-1", access_token: "user-token", generation: "l0158-cutover-1", generations: "@L0158=l0158-cutover-1" })}`;
  const form = await attestedFormRedirect({ query: { id: "task-1", lang: "0158", access_token: "user-token", origin: CONSOLE }, consoleUrl: CONSOLE });
  // The browser follows it to the api.
  const page = await fetch(form.headers.Location, { redirect: "manual" });
  const data = dataUrlOf(page.headers.get("location") ?? "");
  assert.equal(`${data.origin}${data.pathname}`, `${api}/data`);
  assert.equal(data.searchParams.get("generation"), "l0158-cutover-1");
  assert.equal(data.searchParams.get("generations"), "@L0158=l0158-cutover-1");
  assert.deepEqual(seen.map(s => [s.path, s.identity]), [["/form", undefined]]);
});

test("attestation off: the relay sends no identity, and strict still refuses the read", async () => {
  config({});
  const answer = await attestedData({ query: { id: "task-1", connection: "conn-1", access_token: "user-token" } });
  assert.equal(answer.status, 403);
  assert.equal(JSON.parse(answer.body).error.reason, "caller-rejected");
  assert.equal(seen[0].identity, undefined);
});

test("the relay passes only a view's parameters, and the caller's Authorization; never a caller's identity", async () => {
  await attestedData({
    query: { id: "task-1", connection: "conn-1", generation: "g1", generations: "s1", refresh: "1", publication: "p", action: "x", [CALLER_IDENTITY_HEADER]: "forged" },
    authorization: "Bearer user",
  });
  assert.deepEqual(Object.fromEntries(seen[0].query), { id: "task-1", connection: "conn-1", generation: "g1", generations: "s1" });
  assert.equal(seen[0].authorization, "Bearer user");
  assert.equal(seen[0].identity, "id-token");
});

test("the relay needs an id, and refuses repeated parameters", async () => {
  for (const query of [{ connection: "conn-1" }, { id: "", connection: "conn-1" }]) {
    assert.equal((await attestedData({ query })).status, 400, JSON.stringify(query));
    assert.equal((await attestedFormRedirect({ query: { ...query, lang: "0176" }, consoleUrl: CONSOLE })).status, 400, JSON.stringify(query));
  }
  assert.equal((await attestedData({ query: { id: ["a", "b"], connection: "conn-1" } })).status, 400);
  assert.deepEqual(seen, []);
});

test("a view without a connection is relayed too, attested (I6: its system signing needs it)", async () => {
  const form = await attestedFormRedirect({ query: { id: "task-1", lang: "0176", origin: CONSOLE }, consoleUrl: CONSOLE });
  assert.equal(form.status, 302);
  const data = dataUrlOf(form.headers.Location);
  assert.equal(`${data.origin}${data.pathname}`, `${CONSOLE}${ATTESTED_VIEW_DATA_PATH}`);
  const answer = await attestedData({ query: Object.fromEntries(data.searchParams), authorization: "user-token" });
  assert.equal(answer.status, 200);
  assert.deepEqual(seen.map(s => [s.path, s.identity]), [["/form", "id-token"], ["/data", "id-token"]]);
});

test("only the api's own /data is rewritten: any other data URL in the api's redirect is refused", async () => {
  for (const other of [
    () => "https://elsewhere.example.test/data?id=task-1",
    (host: string) => `http://${host}/tasks?id=task-1`,
    () => "not a url",
  ]) {
    redirectData = other;
    const answer = await attestedFormRedirect({ query: view, consoleUrl: CONSOLE });
    assert.equal(answer.status, 502);
  }
  assert.equal(rewriteDataUrl(`${api}/data?id=1&connection=c&access_token=t&generations=s`, `${CONSOLE}/ignored/path`), `${CONSOLE}${ATTESTED_VIEW_DATA_PATH}?id=1&connection=c&generations=s`);
});

test("an api refusal of the form is relayed as it was given", async () => {
  setIdentityTokenProvider(async () => "unregistered");
  resetApiIdentityCache();
  const answer = await attestedFormRedirect({ query: view, consoleUrl: CONSOLE });
  assert.equal(answer.status, 401);
  assert.match(answer.body, /invalid caller identity/);
});

test("readBounded stops at the first chunk past the limit and cancels the stream", async () => {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { pulled += 10; controller.enqueue(new Uint8Array(10).fill(0x61)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  assert.equal(await readBounded(stream as unknown as AsyncIterable<Uint8Array>, 25), null);
  assert.ok(pulled <= 35, String(pulled));
  assert.equal(cancelled, true);
  async function* small() { yield "ab"; yield new Uint8Array([0x63]); }
  assert.equal(await readBounded(small(), 3), "abc");
});
