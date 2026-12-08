// The editor's chat context through the real component chain (console plan,
// chat context; review of #184): Editor → HelpPanel → ChatBot → the generateCode
// fetcher, mounted in JSDOM. Auth is a fake the test controls
// (test-fakes/auth-react.ts); the network is answered in-process: the model and
// data GraphQL reads from a table, and /api/generate captured, never sent.
//
// It checks what the request carries: a value model labelled "model", a /data
// result labelled "runtime", and, after the task or the signed-in user changes,
// nothing of the previous context.
import test from "node:test";
import assert from "node:assert/strict";
import { register, createRequire } from "node:module";
import { JSDOM } from "jsdom";

register("./test-fakes/auth-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const g = globalThis as any;
// JSDOM's classes, not Node's: an Event made from Node's class can't be dispatched on a JSDOM node.
for (const k of ["window", "document", "navigator", "HTMLElement", "Node", "Event", "CustomEvent", "EventTarget", "KeyboardEvent", "MouseEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage", "DOMParser", "Range", "Selection"]) {
  Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true, writable: true });
}
// The chat clears its editor with execCommand, which JSDOM lacks.
(document as any).execCommand = () => false;
g.IS_REACT_ACT_ENVIRONMENT = true;

// ---- the network, answered in-process ----------------------------------------
type Entry = unknown | Promise<unknown>;
const models = new Map<string, Entry>(); // `${uid}::${taskId}` → a getModel result (or a promise of one)
const datas = new Map<string, Entry>(); // `${uid}::${taskId}` → a /data result
const generated: any[] = []; // /api/generate request bodies
const unknownOps = new Set<string>();

const uidOf = (headers: any) => {
  const h = headers instanceof Headers ? headers.get("authorization") : headers?.authorization ?? headers?.Authorization;
  return String(h ?? "").replace(/^token-/, "");
};
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

async function answer(url: string, init: any): Promise<Response> {
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  if (path === "/api/generate") {
    const body = JSON.parse(init.body);
    generated.push(body);
    return json({ src: null, taskId: null, language: body.language, errors: [{ message: "stubbed generation", from: -1, to: -1 }] });
  }
  if (path === "/api") {
    const { query, variables } = JSON.parse(init.body);
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";
    const key = `${uidOf(init.headers)}::${variables?.id}`;
    if (op === "getModel") {
      const m = await models.get(key);
      if (m === undefined) return json({ errors: [{ message: "no model in the test table", extensions: { code: "not-found" } }] });
      return json({ data: { model: m } });
    }
    if (op === "get") return json({ data: { data: JSON.stringify((await datas.get(key)) ?? null) } });
    unknownOps.add(op);
    return json({ data: {} });
  }
  unknownOps.add(path);
  return json({});
}

// graphql-request reaches the network through cross-fetch, which binds node-fetch
// when it loads; the generateCode fetcher uses the global fetch. Both come here.
const crossRequire = createRequire(createRequire(import.meta.url).resolve("graphql-request/package.json"));
const nodeFetchPath = createRequire(crossRequire.resolve("cross-fetch")).resolve("node-fetch");
const fakeFetch: any = (input: any, init: any = {}) => answer(typeof input === "string" ? input : input.url, init);
const nodeFetch = createRequire(nodeFetchPath)(nodeFetchPath);
createRequire(nodeFetchPath).cache[nodeFetchPath]!.exports = Object.assign(fakeFetch, nodeFetch, { default: fakeFetch });
g.fetch = fakeFetch;
(dom.window as any).fetch = fakeFetch;

// ---- the component chain -------------------------------------------------------
const React = (await import("react")).default;
g.React = React;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { SWRConfig } = await import("swr");
const { FirebaseAppProvider } = await import("reactfire");
const { setFakeUser } = await import("./test-fakes/auth-react");
const Editor = (await import("../components/editor")).default;

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => (resolve = r));
  return { promise, resolve };
};

const SRC = 'survey [\n  id "team-retro"\n  session-id get-val-public "itemId"\n]..\n';
const SURVEY = { survey: { id: "team-retro", instance: "team-retro-1", options: ["fix the flaky tests", "cut the build time"] } };
const inspection = (taskId: string, over: any = {}) => ({
  available: true, reason: null, lang: "0182", taskId, stage: 0, stageCount: 1, kind: "value", revision: null, digest: `d-${taskId}`,
  modelJson: JSON.stringify({ lang: "0182", kind: "value", digest: `d-${taskId}`, value: SURVEY }), diagnosticsJson: "[]", ...over,
});
const unavailable = (taskId: string) => inspection(taskId, { available: false, reason: "model-inspection-unsupported", kind: null, digest: null, modelJson: null });

async function mountEditor(taskId: string) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const cache = new Map();
  const render = (id: string) => act(async () => {
    root.render(
      React.createElement(FirebaseAppProvider, { firebaseConfig: { apiKey: "test", projectId: "demo-test", appId: "test" } },
        React.createElement(SWRConfig, { value: { provider: () => cache, dedupingInterval: 0, revalidateOnFocus: false } },
          React.createElement(Editor, { taskId: id, setTaskId: () => {}, setUpstreamLangs: () => {}, lang: "0182", itemId: "item-1", initialCode: SRC, height: "100%" }))));
  });
  await render(taskId);
  await act(async () => { await wait(30); });
  return { container, render, unmount: () => act(async () => root.unmount()) };
}

// Type into the chat's ProseMirror editor and press Enter, as a person would.
async function send(container: HTMLElement, text: string) {
  const pm = container.querySelector(".ProseMirror") as HTMLElement;
  assert.ok(pm, "the chat editor is mounted");
  const before = generated.length;
  await act(async () => {
    pm.innerHTML = `<p>${text}</p>`;
    await wait(20); // ProseMirror reads the DOM change from its MutationObserver
    pm.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await wait(50);
  });
  assert.equal(generated.length, before + 1, "one generation request");
  return generated.at(-1);
}

test.beforeEach(() => {
  models.clear();
  datas.clear();
  window.localStorage.clear();
});

test("a value model reaches the request as the model, labelled model", async () => {
  setFakeUser("ua");
  models.set("ua::t1", inspection("t1"));
  const { container, unmount } = await mountEditor("t1");
  const body = await send(container, "answer it");
  assert.match(body.prompt, /answer it/, "the typed message is what was sent");
  assert.equal(body.language, "0182");
  assert.equal(body.currentSrc, SRC);
  assert.deepEqual(JSON.parse(body.currentData), SURVEY);
  assert.equal(body.currentDataOrigin, "model");
  await unmount();
});

test("without a model, the item's /data result reaches the request, labelled runtime", async () => {
  setFakeUser("ua");
  models.set("ua::t1", unavailable("t1"));
  datas.set("ua::t1", { data: SURVEY });
  const { container, unmount } = await mountEditor("t1");
  const body = await send(container, "answer it");
  assert.deepEqual(JSON.parse(body.currentData), { data: SURVEY });
  assert.equal(body.currentDataOrigin, "runtime");
  await unmount();
});

test("a failed run is not sent: the request carries no data and no label", async () => {
  setFakeUser("ua");
  models.set("ua::t1", unavailable("t1"));
  datas.set("ua::t1", { data: null, errors: [{ message: "fetch failed (503)", from: -1, to: -1 }] });
  const { container, unmount } = await mountEditor("t1");
  const body = await send(container, "answer it");
  assert.equal(body.currentData, null);
  assert.equal(body.currentDataOrigin, undefined);
  await unmount();
});

test("after the task changes, the previous task's context is never sent", async () => {
  setFakeUser("ua");
  models.set("ua::t1", inspection("t1"));
  const next = deferred<unknown>();
  models.set("ua::t2", next.promise);
  const { container, render, unmount } = await mountEditor("t1");
  assert.equal((await send(container, "answer it")).currentDataOrigin, "model");

  await render("t2");
  const pending = await send(container, "answer it");
  assert.equal(pending.currentData, null, "t1's model is not t2's context");
  assert.equal(pending.currentDataOrigin, undefined);

  const T2 = { survey: { id: "team-retro", instance: "team-retro-2", options: ["write better docs"] } };
  await act(async () => { next.resolve(inspection("t2", { modelJson: JSON.stringify({ kind: "value", value: T2 }) })); await wait(30); });
  const body = await send(container, "answer it");
  assert.deepEqual(JSON.parse(body.currentData), T2);
  assert.equal(body.currentDataOrigin, "model");
  await unmount();
});

test("after the signed-in user changes, the previous user's context is never sent", async () => {
  setFakeUser("ua");
  models.set("ua::t1", inspection("t1"));
  const forB = deferred<unknown>();
  models.set("ub::t1", forB.promise);
  datas.set("ub::t1", { data: { survey: { id: "team-retro", instance: "team-retro-3" } } });
  const { container, unmount } = await mountEditor("t1");
  assert.equal((await send(container, "answer it")).currentDataOrigin, "model");

  await act(async () => { setFakeUser("ub"); await wait(30); });
  const pending = await send(container, "answer it");
  assert.equal(pending.currentData, null, "user A's model is not user B's context");
  assert.equal(pending.currentDataOrigin, undefined);

  // B's own read: no model for B, so B's /data, labelled runtime.
  await act(async () => { forB.resolve(unavailable("t1")); await wait(50); });
  const body = await send(container, "answer it");
  assert.deepEqual(JSON.parse(body.currentData), { data: { survey: { id: "team-retro", instance: "team-retro-3" } } });
  assert.equal(body.currentDataOrigin, "runtime");
  await unmount();
});

test.after(() => {
  if (unknownOps.size) console.log("unanswered requests:", [...unknownOps].join(", "));
});
