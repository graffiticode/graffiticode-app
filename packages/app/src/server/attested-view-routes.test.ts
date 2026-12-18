// node:test via tsx: `npm test` (packages/app).
// I4: the app's attesting relay (attested-view-routes.ts), its App Router
// handlers called as Next calls them, against a fake api that answers as the
// strict api does: a read through a connection without X-Caller-Identity is
// refused, and an L0176 compile is system-signed only for a verified
// Graffiticode frontend (graffiticode packages/api/src/preview-context.js).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { NextRequest } from "next/server";
import { configFromEnv, setCoreConfig } from "@graffiticode-app/core/config";
import { setIdentityTokenProvider } from "@graffiticode-app/core/identity-token";
import { resetApiIdentityCache } from "@graffiticode-app/core/lib/api-identity";
import { compileOPTIONS, compilePOST, dataGET, formGET, signOPTIONS, signPOST } from "./attested-view-routes";
import { ATTESTED_COMPILE_LIMIT_BYTES, ATTESTED_SIGN_LIMIT_BYTES } from "@graffiticode-app/core/lib/attested-view";
import { buildSrc } from "../components/FormHarness";

const APP_TOKEN = "app-id-token";
const LANG_FORM = "https://l0180.example.test/form";
const APP = "https://app.example.test";
let server: Server;
let api = "";
const seen: { path: string; identity?: string; authorization?: string; body?: any }[] = [];

before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://placeholder");
    const identity = req.headers["x-caller-identity"] as string | undefined;
    let body: any;
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    seen.push({ path: url.pathname, identity, authorization: req.headers.authorization, body });
    if (url.pathname === "/form") {
      const target = new URLSearchParams({ id: url.searchParams.get("id") ?? "", origin: url.searchParams.get("origin") ?? "", url: `http://${req.headers.host}/data?${new URLSearchParams({ id: url.searchParams.get("id") ?? "", access_token: "t" })}` });
      res.writeHead(302, { Location: `${LANG_FORM}?${target}` }).end();
      return;
    }
    if (url.pathname === "/data") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "success", data: { signed: identity === APP_TOKEN } }));
      return;
    }
    if (url.pathname === "/preview/sign") {
      // Stateless: the system session signs only for a verified frontend.
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(identity === APP_TOKEN ? { request: { signature: "$02$signed" } } : { signing: { unsigned: "no-system-session", message: "unsigned" } }));
      return;
    }
    if (url.pathname === "/compile") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "success", data: { signed: identity === APP_TOKEN } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  api = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, GC_API_ATTESTATION: "on" } as unknown as NodeJS.ProcessEnv));
  process.env.GRAFFITICODE_APP_URL = APP;
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => APP_TOKEN);
});

after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test("the harness opens every preview on the app's relay, same origin", () => {
  assert.equal(buildSrc("task-1", "0180", "user-token", APP), `/api/view/form?lang=0180&id=task-1&access_token=user-token&origin=${encodeURIComponent(APP)}`);
});

test("strict: a preview opens, loads and recompiles through the app, attested as the app, with the user's token", async () => {
  seen.length = 0;
  const open = await formGET(new NextRequest(`${APP}/api/view/form?${new URLSearchParams({ lang: "0180", id: "task-1", access_token: "user-token", origin: APP })}`));
  assert.equal(open.status, 302);
  const relay = new URL(new URL(open.headers.get("location") ?? "").searchParams.get("url") ?? "");
  assert.equal(`${relay.origin}${relay.pathname}`, `${APP}/api/view/data`);
  assert.equal(relay.searchParams.has("access_token"), false);

  const load = await dataGET(new NextRequest(`${relay.origin}${relay.pathname}?id=task-1`, { headers: { Authorization: "user-token" } }));
  assert.equal(load.status, 200);
  assert.equal(load.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual((await load.json()).data, { signed: true });

  assert.equal(compileOPTIONS().status, 204);
  const compiled = await compilePOST(new NextRequest(`${APP}/api/view/compile`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "user-token", "x-graffiticode-storage-type": "persistent" },
    body: JSON.stringify({ id: "task-1", data: { a: 1 }, connectionId: "conn-1" }),
  }));
  assert.equal(compiled.status, 200);
  assert.equal(compiled.headers.get("cache-control"), "no-store");
  assert.deepEqual((await compiled.json()).data, { signed: true });

  assert.deepEqual(seen.map(s => [s.path, s.identity]), [["/form", APP_TOKEN], ["/data", APP_TOKEN], ["/compile", APP_TOKEN]]);
  assert.equal(seen[2].authorization, "user-token");
  assert.deepEqual(seen[2].body, { id: "task-1", data: { a: 1 } });
});

test("strict: L0176's signing through the app is attested and carries the user's token; only the activity passes", async () => {
  seen.length = 0;
  assert.equal(signOPTIONS().status, 204);
  assert.match(signOPTIONS().headers.get("access-control-allow-headers") ?? "", /Authorization/);
  const res = await signPOST(new NextRequest(`${APP}/api/view/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "user-token" },
    body: JSON.stringify({ activity: { type: "questions", data: { questions: [] }, request: { old: 1 } }, connectionId: "conn-1" }),
  }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { request: { signature: "$02$signed" } });
  assert.deepEqual([seen[0].path, seen[0].identity, seen[0].authorization], ["/preview/sign", APP_TOKEN, "user-token"]);
  assert.deepEqual(seen[0].body, { activity: { type: "questions", data: { questions: [] } } });
});

// A body streamed in 64 KiB chunks with no Content-Length (chunked), counting
// what the handler pulls from it.
const CHUNK = 64 * 1024;
const countingBody = (total: number) => {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) {
        controller.close();
        return;
      }
      pulled += CHUNK;
      controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
    },
  }, { highWaterMark: 0 });
  return { stream, pulled: () => pulled };
};

for (const [label, handler, path, limit] of [
  ["recompile", compilePOST, "/api/view/compile", ATTESTED_COMPILE_LIMIT_BYTES],
  ["signing", signPOST, "/api/view/sign", ATTESTED_SIGN_LIMIT_BYTES],
] as const) {
  test(`a chunked ${label} body over the limit, with no Content-Length, is refused without being read past it`, async () => {
    seen.length = 0;
    const body = countingBody(5 * 1024 * 1024);
    const req = new NextRequest(`${APP}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: body.stream, duplex: "half" } as any);
    assert.equal(req.headers.get("content-length"), null);
    const res = await handler(req);
    assert.equal(res.status, 413);
    assert.ok(body.pulled() <= limit + CHUNK, `pulled ${body.pulled()} of a ${limit}-byte limit`);
    assert.deepEqual(seen, []);
  });

  test(`a declared ${label} body over the limit is refused unread`, async () => {
    const body = countingBody(5 * 1024 * 1024);
    const res = await handler(new NextRequest(`${APP}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": String(5 * 1024 * 1024) }, body: body.stream, duplex: "half" } as any));
    assert.equal(res.status, 413);
    assert.ok(body.pulled() <= CHUNK, `pulled ${body.pulled()}`);
  });
}

test("off: the app's preview opens at the api's own /form, same query, the app fetching nothing", async () => {
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api } as unknown as NodeJS.ProcessEnv));
  try {
    seen.length = 0;
    const query = new URLSearchParams({ lang: "0180", id: "task-1", access_token: "user-token", origin: APP });
    const open = await formGET(new NextRequest(`${APP}/api/view/form?${query}`));
    assert.equal(open.status, 302);
    const target = new URL(open.headers.get("location") ?? "");
    assert.equal(`${target.origin}${target.pathname}`, `${api}/form`);
    assert.deepEqual(Object.fromEntries(target.searchParams), Object.fromEntries(query));
    assert.equal(seen.length, 0);
  } finally {
    setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, GC_API_ATTESTATION: "on" } as unknown as NodeJS.ProcessEnv));
    resetApiIdentityCache();
  }
});

// I4 option C: on a staged candidate's own tag URL, the relay names that tag,
// the origin FormHarness gives the View (window.location.origin); nothing
// else in the request can.
test("a candidate reached at its own tag relays through that tag; no other Host or X-Forwarded-Host does", async () => {
  const saved = { K_SERVICE: process.env.K_SERVICE, K_REVISION: process.env.K_REVISION, GC_CANDIDATE_TAG_DOMAIN: process.env.GC_CANDIDATE_TAG_DOMAIN };
  const tagHost = "rmxzzzzz1-abc123---app-cfdwwd7ega-uc.a.run.app";
  const tag = `https://${tagHost}`;
  Object.assign(process.env, { K_SERVICE: "app", K_REVISION: "app-rmxzzzzz1-abc123", GC_CANDIDATE_TAG_DOMAIN: "app-cfdwwd7ega-uc.a.run.app" });
  try {
    const relayOf = async (url: string, headers: Record<string, string>) => {
      const open = await formGET(new NextRequest(`${url}/api/view/form?${new URLSearchParams({ lang: "0180", id: "task-1", access_token: "user-token", origin: tag })}`, { headers }));
      assert.equal(open.status, 302);
      const relay = new URL(new URL(open.headers.get("location") ?? "").searchParams.get("url") ?? "");
      return `${relay.origin}${relay.pathname}`;
    };
    assert.equal(await relayOf(tag, { host: tagHost }), `${tag}/api/view/data`);
    assert.equal(await relayOf(tag, { host: tagHost, "x-forwarded-host": "evil.example" }), `${tag}/api/view/data`);
    assert.equal(await relayOf(APP, { host: new URL(APP).host, "x-forwarded-host": tagHost }), `${APP}/api/view/data`);
    assert.equal(await relayOf(tag, { host: "rmxothert-000000---app-cfdwwd7ega-uc.a.run.app" }), `${APP}/api/view/data`);
    assert.equal(await relayOf(tag, { host: "rmxzzzzz1-abc123---console-cfdwwd7ega-uc.a.run.app" }), `${APP}/api/view/data`);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
