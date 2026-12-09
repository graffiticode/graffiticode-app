// GC_API_ATTESTATION off, with the View in production today: the published
// @graffiticode/l0000-view 0.6.0 (installed from npm, test-only, as
// `l0000-view-060`).
//
// 0.6.0 reads `generation` and `generations` only from a `?url=` whose path is
// exactly /data (its lib/api.ts dataGenerationsFor), and loads from the api
// itself. `generation` selects L0158's compile store (COMPILE_GENERATION_L0158)
// and `generations` the B4 immutability namespace, so a rewritten data URL
// (/api/view/data) loses both. Off, a console preview must reach the View
// with the api's own data URL, exactly as before the relay. On, the relay
// rewrites it, which only l0000-view >= 0.6.1 follows (attested-view-routes
// and graffiticode languages/l0000/packages/view test that path).
//
// The fake api's /form answers as graffiticode packages/api/src/routes/form.js
// does with COMPILE_GENERATION_L0158 and a language generation set.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { configFromEnv, setCoreConfig } from "@graffiticode-app/core/config";
import { setIdentityTokenProvider } from "@graffiticode-app/core/identity-token";
import { resetApiIdentityCache } from "@graffiticode-app/core/lib/api-identity";
import formHandler from "../pages/api/view/form";
import { formViewUrl } from "./form-url";

const LANG_ORIGIN = "https://l0176.example.test";
const GENERATION = "l0158-cutover-1";
const GENERATIONS = "@L0158=l0158-cutover-1";
const CONSOLE = "https://console.example.test";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: `${LANG_ORIGIN}/`, pretendToBeVisual: true });
const g = globalThis as any;
// The page's globals, present only while the View runs: with `window` defined,
// core (the console's server code here) takes itself for a browser.
const DOM_GLOBALS = ["window", "document", "navigator", "HTMLElement", "Node", "Event", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"];
const before_ = Object.fromEntries(DOM_GLOBALS.map(k => [k, Object.getOwnPropertyDescriptor(g, k)]));
const domOn = () => {
  for (const k of DOM_GLOBALS) {
    if (!before_[k] || k === "window" || k === "document") Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true, writable: true });
  }
};
const domOff = () => {
  for (const k of DOM_GLOBALS) {
    const was = before_[k];
    if (was) Object.defineProperty(g, k, was);
    else delete g[k];
  }
};
domOn();
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = (await import("react")).default;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { View } = await import("l0000-view-060");
// Its package.json, beside the dist/ its exports point at.
const viewVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.resolve("l0000-view-060")), "utf8")).version;

domOff();

const realFetch = globalThis.fetch;
let apiServer: Server;
let api = "";

before(async () => {
  apiServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://placeholder");
    if (url.pathname !== "/form") {
      res.writeHead(404).end();
      return;
    }
    // routes/form.js: the token and origin on the page; the api's own /data,
    // with the token, the L0158 generation and the switch generations, as `url`.
    const id = url.searchParams.get("id") ?? "";
    const token = url.searchParams.get("access_token");
    const data = new URLSearchParams({ id, ...(token ? { access_token: token } : {}), generation: GENERATION, generations: GENERATIONS });
    const page = new URLSearchParams({ ...(token ? { access_token: token } : {}), origin: url.searchParams.get("origin") ?? "", id, url: `http://${req.headers.host}/data?${data}` });
    res.writeHead(302, { Location: `${LANG_ORIGIN}/form?${page}`, "Cache-Control": "no-store" }).end();
  });
  await new Promise<void>(resolve => apiServer.listen(0, "127.0.0.1", resolve));
  const address = apiServer.address();
  api = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  process.env.CONSOLE_URL = CONSOLE;
});

after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  globalThis.fetch = realFetch;
  await new Promise<void>(resolve => apiServer.close(() => resolve()));
});

// The console's real /api/view/form handler, called as Next calls it.
const openConsoleForm = async (path: string) => {
  const url = new URL(path, CONSOLE);
  const out: { status: number; headers: Record<string, string>; body?: unknown } = { status: 0, headers: {} };
  const res: any = {
    setHeader(name: string, value: string) { out.headers[name.toLowerCase()] = value; },
    status(code: number) { out.status = code; return res; },
    send(body: unknown) { out.body = body; return res; },
    json(body: unknown) { out.body = body; return res; },
    end() { return res; },
  };
  await formHandler({ method: "GET", query: Object.fromEntries(url.searchParams), headers: {} }, res);
  return out;
};

// The browser: the iframe's URL (lib/form-url.ts), through every redirect to
// the language's page.
const languagePage = async () => {
  const src = formViewUrl({ lang: "0158", id: "task-1", accessToken: "user-token", origin: CONSOLE });
  let open = await openConsoleForm(src);
  assert.equal(open.status, 302);
  let location = open.headers.location;
  while (!location.startsWith(LANG_ORIGIN)) {
    const next = await realFetch(location, { redirect: "manual" });
    assert.equal(next.status, 302);
    location = next.headers.get("location") ?? "";
  }
  return location;
};

// The published View, mounted on the language's page: the URL of its first
// data load and the Authorization it sends.
const viewLoad = async (page: string) => {
  dom.reconfigure({ url: page });
  domOn();
  const loads: { url: string; authorization: string }[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    loads.push({ url: String(input), authorization: init?.headers?.Authorization ?? init?.headers?.authorization ?? "" });
    return new Response(JSON.stringify({ status: "success", data: { ok: true } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(View, { Form: () => null })); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = realFetch;
    domOff();
  }
  const data = loads.find(l => new URL(l.url).pathname === "/data");
  assert.ok(data, `the View loaded its data: ${JSON.stringify(loads)}`);
  return { url: new URL(data.url), authorization: data.authorization };
};

const attestation = (on: boolean) => {
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, ...(on ? { GC_API_ATTESTATION: "on" } : {}) } as unknown as NodeJS.ProcessEnv));
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => "console-id-token");
};

test("the View under test is the published 0.6.0", () => {
  assert.equal(viewVersion, "0.6.0");
});

test("off: a console preview reaches the 0.6.0 View with the api's own data URL, and its load keeps generation and generations", async () => {
  attestation(false);
  const page = await languagePage();
  const url = new URL(new URL(page).searchParams.get("url") ?? "");
  assert.equal(`${url.origin}${url.pathname}`, `${api}/data`);
  const load = await viewLoad(page);
  assert.equal(load.url.pathname, "/data");
  assert.equal(load.url.searchParams.get("id"), "task-1");
  assert.equal(load.url.searchParams.get("generation"), GENERATION);
  assert.equal(load.url.searchParams.get("generations"), GENERATIONS);
  assert.equal(load.authorization, "user-token");
});

test("on (why off must not relay): the rewritten data URL makes 0.6.0 drop both", async () => {
  attestation(true);
  const page = await languagePage();
  const url = new URL(new URL(page).searchParams.get("url") ?? "");
  assert.equal(`${url.origin}${url.pathname}`, `${CONSOLE}/api/view/data`);
  assert.equal(url.searchParams.get("generation"), GENERATION);
  const load = await viewLoad(page);
  assert.equal(load.url.searchParams.has("generation"), false);
  assert.equal(load.url.searchParams.has("generations"), false);
});
