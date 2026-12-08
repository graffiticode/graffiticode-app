// The editor's Spec tab, written from the model (plan PR D). Its key is the
// model's identity for this task and audience, so a runtime-only change
// fetches nothing and a new compiler revision refetches while mounted; a
// language with no model says so without asking; typed refusals are worded
// from their extensions.
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const g = globalThis as any;
for (const k of ["window", "document", "navigator", "HTMLElement", "Node", "Event", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  if (!(k in g) || k === "window" || k === "document") Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = (await import("react")).default;
g.React = React;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { SWRConfig } = await import("swr");
const { SpecPanel, SPEC_TEXT, specKeyFor, specErrorText } = await import("../components/SpecPanel");

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const clientError = (message: string, extensions: unknown) => Object.assign(new Error(message), { response: { errors: [{ message, extensions }] } });
const identity = (over: any = {}) => ({
  audience: "u", taskId: "t1", stage: 0, available: true, reason: null, lang: "0185", kind: "plan", revision: "r1", digest: "d1", ...over,
});
const user = { uid: "u" };

test("the key is the audience, item, task and model identity, and nothing without a model for them", () => {
  const key = specKeyFor({ uid: "u", id: "item-1", taskId: "t1", identity: identity() });
  assert.equal(key, "getSpec::u::item-1::t1::d1::r1");
  // Nothing at runtime is part of it: an equal identity is the same key.
  assert.equal(specKeyFor({ uid: "u", id: "item-1", taskId: "t1", identity: identity() }), key);
  assert.notEqual(specKeyFor({ uid: "u", id: "item-1", taskId: "t1", identity: identity({ revision: "r2" }) }), key);
  assert.notEqual(specKeyFor({ uid: "u", id: "item-1", taskId: "t1", identity: identity({ digest: "d2" }) }), key);
  for (const over of [{ taskId: "t0" }, { audience: "other" }, { available: false }]) {
    assert.equal(specKeyFor({ uid: "u", id: "item-1", taskId: "t1", identity: identity(over) }), null, JSON.stringify(over));
  }
  assert.equal(specKeyFor({ uid: "u", id: "item-1", taskId: "t1", identity: null }), null);
});

test("typed refusals are worded from their extensions", () => {
  assert.equal(specErrorText(clientError("x", { code: "spec_unavailable", reason: "model-inspection-unsupported" })), `${SPEC_TEXT.unavailable} (model-inspection-unsupported)`);
  assert.equal(specErrorText(clientError("x", { code: "spec_compile_failed" })), SPEC_TEXT.compileFailed);
  assert.equal(specErrorText(clientError("x", { code: "conflict" })), SPEC_TEXT.noTask);
  assert.equal(specErrorText(clientError("Spec isn't available", { code: "unavailable" })), SPEC_TEXT.failed);
  assert.equal(specErrorText(new Error("network")), SPEC_TEXT.failed);
});

async function mount(fetchSpec: (p: any) => Promise<any>, props: any) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const cache = new Map();
  const render = (next: any) => act(async () => {
    root.render(React.createElement(SWRConfig, { value: { provider: () => cache, dedupingInterval: 0, revalidateOnFocus: false, shouldRetryOnError: false } },
      React.createElement(SpecPanel, { id: "item-1", user, taskId: "t1", fetchSpec, settleMs: 5, ...next })));
  });
  await render(props);
  await act(async () => { await wait(40); });
  const status = () => container.querySelector("[data-spec-status]")?.getAttribute("data-spec-status");
  return { container, status, rerender: async (next: any) => { await render(next); await act(async () => { await wait(40); }); }, unmount: () => act(async () => root.unmount()) };
}

test("a language with no model says so and asks for nothing", async () => {
  let calls = 0;
  const m = await mount(async () => { calls++; return { spec: "x" }; }, { identity: identity({ available: false, reason: "model-inspection-unsupported", kind: null, digest: null, revision: null }) });
  assert.equal(m.status(), "unavailable");
  assert.equal(m.container.textContent, `${SPEC_TEXT.unavailable} (model-inspection-unsupported)`);
  assert.equal(calls, 0);
  await m.unmount();
});

test("waits for the model, fetches once, keeps it across a runtime-only change, and refetches on a new revision", async () => {
  const asked: any[] = [];
  const fetchSpec = async (p: any) => { asked.push(p); return { spec: `spec ${asked.length}` }; };
  const m = await mount(fetchSpec, { identity: null });
  assert.equal(m.status(), "settling");
  assert.equal(asked.length, 0);

  await m.rerender({ identity: identity() });
  assert.equal(m.status(), "loaded");
  assert.equal(m.container.textContent, "spec 1");
  assert.equal(asked.length, 1);

  // An L0185 refresh changes State and Form only: the inspection is re-read with the same identity.
  await m.rerender({ identity: { ...identity() } });
  assert.equal(asked.length, 1);
  assert.equal(m.container.textContent, "spec 1");

  // A compiler release changes the revision for the same task: refetched while mounted.
  await m.rerender({ identity: identity({ revision: "r2" }) });
  assert.equal(asked.length, 2);
  assert.equal(m.container.textContent, "spec 2");

  // Another task's inspection is not this task's model: nothing is asked for it.
  await m.rerender({ identity: identity({ taskId: "t0", revision: "r3" }) });
  assert.equal(m.status(), "settling");
  assert.equal(asked.length, 2);
  await m.unmount();
});

test("a refusal from the server is worded from its extensions", async () => {
  const m = await mount(async () => { throw clientError("get_spec: failed to compile", { code: "spec_compile_failed", category: "malformed" }); }, { identity: identity() });
  assert.equal(m.status(), "error");
  assert.equal(m.container.textContent, SPEC_TEXT.compileFailed);
  await m.unmount();
});
