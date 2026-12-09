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
import { compileOPTIONS, compilePOST, dataGET, formGET } from "./attested-view-routes";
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

test("a recompile over the size limit is refused before it is read", async () => {
  const res = await compilePOST(new NextRequest(`${APP}/api/view/compile`, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": String(5 * 1024 * 1024) }, body: "{}" }));
  assert.equal(res.status, 413);
});
