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
import { attestedData, attestedFormRedirect, readBounded, rewriteDataUrl, legacyDirectRenderer, LEGACY_DIRECT_RENDERERS, ATTESTED_VIEW_DATA_PATH } from "../src/lib/attested-view.js";
import { setInstalledProfile } from "../src/profile/current.js";

const CONSOLE = "https://console.example.test";
const LANG_FORM = "https://l0176.example.test/form";
let server: Server;
let api = "";
let seen: { path: string; query: URLSearchParams; identity: string | undefined; authorization: string | undefined }[] = [];
let redirectData: ((host: string) => string) | null = null;
// The language form the fake api's /form names; LANG_FORM unless a test sets it.
let formTarget: string | null = null;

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
      res.writeHead(302, { Location: `${formTarget ?? LANG_FORM}?${target}` }).end();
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
  formTarget = null;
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

// I4 compatibility (owner decision 2026-12-18): the ten legacy renderers keep
// their direct path; every other View is relayed.
const LEGACY_FORM = "https://l0166.graffiticode.org/form";
const generationsData = (host: string) =>
  `http://${host}/data?${new URLSearchParams({ id: "task-1", access_token: "user-token", generation: "g-1", generations: "@L0166=legacy-1" })}`;

test("legacy renderer: the api's redirect is passed on unrewritten, generations kept, the form still attested", async () => {
  formTarget = LEGACY_FORM;
  redirectData = generationsData;
  const form = await attestedFormRedirect({ query: { id: "task-1", lang: "0166", access_token: "user-token", origin: CONSOLE }, consoleUrl: CONSOLE });
  assert.equal(form.status, 302);
  assert.equal(form.headers["Cache-Control"], "no-store");
  const page = new URL(form.headers.Location);
  assert.equal(`${page.origin}${page.pathname}`, LEGACY_FORM);
  // The View's data URL is the api's own /data, exactly as the api gave it:
  // the namespace (id), generation and generations are untouched.
  assert.equal(page.searchParams.get("url"), generationsData(new URL(api).host));
  const data = dataUrlOf(form.headers.Location);
  assert.equal(`${data.origin}${data.pathname}`, `${api}/data`);
  assert.equal(data.searchParams.get("generation"), "g-1");
  assert.equal(data.searchParams.get("generations"), "@L0166=legacy-1");
  // Only the attested /form was fetched; nothing was relayed.
  assert.deepEqual(seen.map(s => [s.path, s.identity]), [["/form", "id-token"]]);
});

test("legacy direct path matches what the browser got before the relay (attestation off)", async () => {
  formTarget = LEGACY_FORM;
  redirectData = generationsData;
  const on = await attestedFormRedirect({ query: { id: "task-1", lang: "0166", access_token: "user-token" }, consoleUrl: CONSOLE });
  config({});
  const off = await attestedFormRedirect({ query: { id: "task-1", lang: "0166", access_token: "user-token" }, consoleUrl: CONSOLE });
  // Off, the browser follows the api's /form itself; the page it lands on is the same.
  const followed = await fetch(off.headers.Location, { redirect: "manual" });
  assert.equal(on.headers.Location, followed.headers.get("location"));
});

// The approved 21 (graffiticode#537, 2026-12-18): ten catalogued, eleven not.
const APPROVED: Record<string, string> = {
  "0152": "https://l0152.graffiticode.org", "0153": "https://l0153.graffiticode.org", "0154": "https://l0154.graffiticode.org",
  "0159": "https://l0159.graffiticode.org", "0166": "https://l0166.graffiticode.org", "0169": "https://l0169.graffiticode.org",
  "0170": "https://l0170.graffiticode.org", "0171": "https://l0171.graffiticode.org", "0172": "https://l0172.graffiticode.org",
  "0173": "https://l0173.graffiticode.org",
  "0001": "https://l0001.graffiticode.org", "0002": "https://l0002.graffiticode.org", "0011": "https://l0011.graffiticode.org",
  "0012": "https://l0012.graffiticode.org", "0137": "https://l0137.graffiticode.org", "0151": "https://l0151.graffiticode.org",
  "0157": "https://l0157.graffiticode.org", "0161": "https://l0161.graffiticode.org",
  "0165": "https://l0165-656973052505.us-central1.run.app", "0167": "https://l0167-656973052505.us-central1.run.app",
  "0168": "https://l0168-656973052505.us-central1.run.app",
};

// Runs `fn` as another installation (an installed profile with `id`).
const asInstallation = async (id: string, fn: () => Promise<void> | void) => {
  setInstalledProfile({ profile: { installation: { id } } as any, digest: "test" });
  try { await fn(); } finally { setInstalledProfile(null); }
};

test("exactly the 21 approved renderers are direct, each by its exact origin", () => {
  assert.deepEqual({ ...LEGACY_DIRECT_RENDERERS }, APPROVED);
  for (const [id, origin] of Object.entries(APPROVED)) assert.equal(legacyDirectRenderer(new URL(`${origin}/form?id=x`)), id, origin);
  for (const url of [
    "https://l0176.graffiticode.org/form", // a modern View (and where L0158 items render)
    "https://l0158.graffiticode.org/form", // L0158's own obsolete View is not exempt
    "https://l0180.graffiticode.org/form",
    "https://l0156-656973052505.us-central1.run.app/form", // configured, no items, not approved
    "https://l0165.graffiticode.org/form", // L0165's approved origin is its Cloud Run host only
    "https://l0165-656973052505.us-east1.run.app/form", // another region
    "https://l0165-000000000000.us-central1.run.app/form", // another project number
    "https://evil-656973052505.us-central1.run.app/form", // no run.app wildcard
    "https://rmxtag---l0166-sja7fatcta-uc.a.run.app/form", // a candidate tag
    "http://l0166.graffiticode.org/form", // scheme
    "https://l0166.graffiticode.org:8443/form", // port
    "https://l0166.graffiticode.org.example.test/form", // lookalike
    "https://xl0166.graffiticode.org/form",
    "https://l0166.graffiticode.org/data", // not a form
    "https://l0165-656973052505.us-central1.run.app/data",
  ]) assert.equal(legacyDirectRenderer(new URL(url)), null, url);
});

test("the policy is Graffiticode's: no profile, or a profile whose installation id is graffiticode", async () => {
  assert.equal(legacyDirectRenderer(new URL("https://l0166.graffiticode.org/form")), "0166");
  await asInstallation("graffiticode", () => {
    assert.equal(legacyDirectRenderer(new URL("https://l0166.graffiticode.org/form")), "0166");
    assert.equal(legacyDirectRenderer(new URL("https://l0168-656973052505.us-central1.run.app/form")), "0168");
  });
});

test("another installation relays every View: with its own language origins, and with Graffiticode's", async () => {
  await asInstallation("alpha", async () => {
    // Its own language servers: nothing is exempt.
    assert.equal(legacyDirectRenderer(new URL("https://l0166.alpha.example.test/form")), null);
    // The very same origins Graffiticode exempts: still nothing.
    for (const origin of Object.values(APPROVED)) assert.equal(legacyDirectRenderer(new URL(`${origin}/form`)), null, origin);
    // End to end: the api names a legacy renderer, and the View is relayed.
    formTarget = LEGACY_FORM;
    redirectData = generationsData;
    const form = await attestedFormRedirect({ query: { id: "task-1", lang: "0166", access_token: "user-token" }, consoleUrl: CONSOLE });
    const data = dataUrlOf(form.headers.Location);
    assert.equal(`${data.origin}${data.pathname}`, `${CONSOLE}${ATTESTED_VIEW_DATA_PATH}`);
    assert.equal(data.searchParams.get("generations"), "@L0166=legacy-1");
  });
});

test("a Cloud Run legacy renderer is direct end to end, generations kept", async () => {
  formTarget = "https://l0165-656973052505.us-central1.run.app/form";
  redirectData = generationsData;
  const form = await attestedFormRedirect({ query: { id: "task-1", access_token: "user-token" }, consoleUrl: CONSOLE });
  assert.equal(new URL(form.headers.Location).origin, "https://l0165-656973052505.us-central1.run.app");
  assert.equal(new URL(form.headers.Location).searchParams.get("url"), generationsData(new URL(api).host));
});

test("the renderer is the one the api resolves; the client's lang selects nothing", async () => {
  // A legacy lang label, but the api renders in a modern View (as an L0158
  // item renders in L0176's under its generation): relayed.
  const relayed = await attestedFormRedirect({ query: { id: "task-1", lang: "0166", access_token: "user-token" }, consoleUrl: CONSOLE });
  assert.equal(`${dataUrlOf(relayed.headers.Location).origin}${dataUrlOf(relayed.headers.Location).pathname}`, `${CONSOLE}${ATTESTED_VIEW_DATA_PATH}`);
  // A modern label, but the api names a legacy renderer: direct.
  formTarget = LEGACY_FORM;
  const direct = await attestedFormRedirect({ query: { id: "task-1", lang: "0176", access_token: "user-token" }, consoleUrl: CONSOLE });
  assert.equal(`${dataUrlOf(direct.headers.Location).origin}${dataUrlOf(direct.headers.Location).pathname}`, `${api}/data`);
});

test("legacy renderer: a data URL that isn't the api's own /data is still refused", async () => {
  formTarget = LEGACY_FORM;
  redirectData = () => "https://elsewhere.example.test/data?id=task-1";
  const form = await attestedFormRedirect({ query: { id: "task-1", access_token: "user-token" }, consoleUrl: CONSOLE });
  assert.equal(form.status, 502);
});

test("legacy renderer: an api refusal is relayed as given, and attestation off is unchanged", async () => {
  formTarget = LEGACY_FORM;
  config({});
  const off = await attestedFormRedirect({ query: { id: "task-1", lang: "0166" }, consoleUrl: CONSOLE });
  assert.equal(off.status, 302);
  assert.ok(off.headers.Location.startsWith(`${api}/form?`));
  assert.equal(seen.length, 0);
});
