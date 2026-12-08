// The editor's Model tab (plan PR C), mounted: a failed request is said in the
// banner and retried only as its recovery allows (ported from the Data tab's
// test); an unavailable inspection says so; blocking diagnostics are listed
// and reported, with no model; a stale answer is never reported for another
// chain; and another user's model is never shown or kept after an account change.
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
const { ModelPanel, MODEL_TEXT } = await import("../components/ModelPanel");
const { useDropModelsOnUserChange } = await import("../hooks/use-item-model");
const { useEditorModel } = await import("../hooks/use-editor-model");
const { AUTOMATIC_RETRY_LIMIT } = await import("@graffiticode-app/core/lib/compile-problems");

const RETRY_MS = 5;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const clientError = (message: string, extensions: unknown) => Object.assign(new Error(`${message}: {"response":{}}`), { response: { errors: [{ message, extensions }] } });

const inspection = (over: any = {}) => ({
  available: true, reason: null, lang: "L0185", taskId: "t1", stage: 0, stageCount: 1,
  kind: "plan", revision: "r1", digest: "d1", model: { steps: ["fetch"] }, diagnostics: [], ...over,
});

const swr = (cache: Map<any, any>) => ({ provider: () => cache, dedupingInterval: 0, revalidateOnFocus: false, errorRetryInterval: RETRY_MS });

async function mount(fetchModel: (p: any) => Promise<any>, { id = "t1", settle = 50, props = {} }: { id?: string; settle?: number; props?: any } = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const failures: any[] = [];
  const changes: any[] = [];
  const render = (props: any) => act(async () => {
    root.render(React.createElement(SWRConfig, { value: swr(new Map()) },
      React.createElement(ModelPanel, { id, user: { uid: "u" }, fetchModel, retryInterval: RETRY_MS, onRequestFailure: (f: any) => failures.push(f), onModelChange: (c: any) => changes.push(c), ...props })));
  });
  await render(props);
  await act(async () => { await wait(settle); });
  return { container, failures, changes, unmount: () => act(async () => root.unmount()) };
}

const counted = (fail: () => unknown) => {
  const calls = { n: 0 };
  return { calls, fetchModel: async () => { calls.n++; throw fail(); } };
};
const settleRetries = RETRY_MS * 2 ** (AUTOMATIC_RETRY_LIMIT + 1) + 200;

test("recovery none: one request, no automatic retry, no Retry button, and the banner says so", async () => {
  const { calls, fetchModel } = counted(() => clientError("permission denied", { version: 1, category: "permission", recovery: { action: "none", operation: null } }));
  const { container, failures, changes, unmount } = await mount(fetchModel, { settle: settleRetries });
  assert.equal(calls.n, 1);
  assert.match(container.textContent ?? "", /permission denied/);
  assert.equal(container.querySelector("button"), null);
  assert.equal(failures.at(-1)?.message, "permission denied");
  assert.deepEqual(changes, []);
  await unmount();
});

test("reauthenticate: one request, no automatic retry", async () => {
  const { calls, fetchModel } = counted(() => clientError("token expired", { version: 1, category: "authentication", recovery: { action: "reauthenticate", operation: null } }));
  const { container, unmount } = await mount(fetchModel, { settle: settleRetries });
  assert.equal(calls.n, 1);
  assert.match(container.textContent ?? "", /Sign in again, then reload\./);
  await unmount();
});

test("no recovery (a network error): no automatic retry, but Retry is offered and re-reads once", async () => {
  const { calls, fetchModel } = counted(() => new TypeError("Failed to fetch"));
  const { container, unmount } = await mount(fetchModel, { settle: settleRetries });
  assert.equal(calls.n, 1);
  const retry = container.querySelector("button");
  assert.equal(retry?.textContent, "Retry");
  await act(async () => { retry!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await wait(50); });
  assert.equal(calls.n, 2);
  await unmount();
});

test("retry-same-key: retried automatically, at most the limit", async () => {
  const { calls, fetchModel } = counted(() => clientError("the data service didn't answer", { version: 1, category: "unavailable", recovery: { action: "retry-same-key", operation: null } }));
  const { unmount } = await mount(fetchModel, { settle: settleRetries });
  assert.equal(calls.n, 1 + AUTOMATIC_RETRY_LIMIT);
  await unmount();
});

test("a model: its header, no banner, and the change reported with its identity", async () => {
  const { container, failures, changes, unmount } = await mount(async () => inspection({ stage: 1, stageCount: 2 }), { props: { stage: 1 } });
  assert.equal(container.querySelector("[data-model-header]")?.textContent, "L0185 · stage 2 of 2 · plan · r1");
  assert.doesNotMatch(container.textContent ?? "", /couldn't be loaded/);
  assert.ok(failures.every(f => f === null));
  assert.deepEqual(changes, [{
    model: { steps: ["fetch"] }, diagnostics: [],
    identity: { audience: "u", taskId: "t1", stage: 1, available: true, reason: null, lang: "L0185", kind: "plan", revision: "r1", digest: "d1" },
  }]);
  await unmount();
  // Read for stage 0, answered for stage 1: not this panel's answer.
  const other = await mount(async () => inspection({ stage: 1, stageCount: 2 }));
  assert.equal(other.container.querySelector("[data-model-panel]"), null);
  assert.deepEqual(other.changes, []);
  await other.unmount();
});

test("an unavailable inspection says so, shows no model, and is reported as unavailable", async () => {
  const { container, changes, unmount } = await mount(async () => inspection({
    available: false, reason: "model-inspection-unsupported", lang: "L0002", kind: null, revision: null, digest: null, model: null,
  }));
  const text = container.querySelector("[data-model-unavailable]")?.textContent ?? "";
  assert.match(text, new RegExp(MODEL_TEXT.unavailable.replace(/[.?]/g, "\\$&")));
  assert.match(text, /model-inspection-unsupported/);
  assert.equal(changes.at(-1)?.identity.available, false);
  assert.equal(changes.at(-1)?.model, null);
  await unmount();
});

test("blocking diagnostics: listed, no model, and reported for the Code marks", async () => {
  const diagnostics = [{ message: "unknown word", from: 3, to: 7, severity: "error" }, { message: "unplaced", from: -1, to: -1 }];
  const { container, changes, unmount } = await mount(async () => inspection({ kind: null, digest: null, model: null, diagnostics }));
  const listed = container.querySelector("[data-model-diagnostics]")?.textContent ?? "";
  assert.match(listed, /\[3–7\] unknown word/);
  assert.match(listed, /unplaced/);
  assert.equal(container.querySelector("[data-model-none]")?.textContent, MODEL_TEXT.noModel);
  assert.deepEqual(changes.at(-1)?.diagnostics, diagnostics);
  await unmount();
});

test("an answer for another chain is never shown or reported", async () => {
  const { container, changes, unmount } = await mount(async () => inspection({ taskId: "other" }));
  assert.equal(container.querySelector("[data-model-panel]"), null);
  assert.deepEqual(changes, []);
  await unmount();
});

// [S1] An account change: A's model is never rendered for B, B's request is
// made, and what B gets (its model, or its refusal) is what is shown.
test("switching accounts never shows the previous user's model, and drops it from the cache", async () => {
  const cache = new Map();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let releaseB: (v: any) => void = () => {};
  const requested: string[] = [];
  const fetchModel = (p: any) => {
    requested.push(p.user.uid);
    if (p.user.uid === "A") return Promise.resolve(inspection({ model: { owner: "A-secret" } }));
    return new Promise(resolve => { releaseB = resolve; });
  };
  const Panel = ({ user }: any) => {
    useDropModelsOnUserChange(user.uid);
    return React.createElement(ModelPanel, { id: "t1", user, fetchModel, retryInterval: RETRY_MS });
  };
  const render = (uid: string) => act(async () => {
    root.render(React.createElement(SWRConfig, { value: swr(cache) }, React.createElement(Panel, { user: { uid } })));
  });
  await render("A");
  await act(async () => { await wait(30); });
  assert.match(container.textContent ?? "", /A-secret/);
  const entriesOf = (uid: string) => [...cache.entries()].filter(([k]) => String(k).includes(`getModel::${uid}::`));
  assert.ok(entriesOf("A").some(([, v]) => v?.data !== undefined), "A's model is cached");
  await render("B");
  await act(async () => { await wait(30); });
  assert.deepEqual(requested, ["A", "B"]);
  assert.doesNotMatch(container.textContent ?? "", /A-secret/);
  assert.ok(entriesOf("A").every(([, v]) => v?.data === undefined), "A's model is dropped from the cache");
  await act(async () => { releaseB(inspection({ model: { owner: "B-own" } })); await wait(30); });
  assert.match(container.textContent ?? "", /B-own/);
  assert.doesNotMatch(container.textContent ?? "", /A-secret/);
  await act(async () => root.unmount());
});

test("switching to a user who is refused shows the refusal, never the previous user's model", async () => {
  const cache = new Map();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const fetchModel = async (p: any) => {
    if (p.user.uid === "A") return inspection({ model: { owner: "A-secret" } });
    throw clientError("not allowed", { version: 1, category: "permission", recovery: { action: "none", operation: null } });
  };
  const Panel = ({ user }: any) => {
    useDropModelsOnUserChange(user.uid);
    return React.createElement(ModelPanel, { id: "t1", user, fetchModel, retryInterval: RETRY_MS });
  };
  for (const uid of ["A", "B"]) {
    await act(async () => { root.render(React.createElement(SWRConfig, { value: swr(cache) }, React.createElement(Panel, { user: { uid } }))); });
    await act(async () => { await wait(30); });
  }
  assert.match(container.textContent ?? "", /not allowed/);
  assert.doesNotMatch(container.textContent ?? "", /A-secret/);
  await act(async () => root.unmount());
});

// The editor's own hold on the inspection (review of #181): what Copy All
// copies, and the Code marks, come from React state that dropping SWR entries
// doesn't touch. Mounted as the editor mounts it: its useEditorModel and the
// actual ModelPanel, keyed by the signed-in user. After switching from A to
// B, nothing of A's is ever copied or used, while B's request is pending,
// once B is refused, or once B has its own.
test("Copy All never copies the previous user's model across an account change", async () => {
  const cache = new Map();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let answerB: (outcome: { model?: any; refuse?: boolean }) => void = () => {};
  const fetchModel = (p: any) => {
    if (p.user.uid === "A") return Promise.resolve(inspection({ model: { owner: "A-secret" } }));
    return new Promise((resolve, reject) => {
      answerB = ({ model, refuse }) => refuse
        ? reject(clientError("not allowed", { version: 1, category: "permission", recovery: { action: "none", operation: null } }))
        : resolve(inspection({ model }));
    });
  };
  const seen: { copy: string; current: any }[] = [];
  const Editorish = ({ user }: any) => {
    useDropModelsOnUserChange(user.uid);
    const { current, onModelChange, copyText } = useEditorModel({ taskId: "t1", audience: user.uid });
    seen.push({ copy: copyText({ tab: "Model", specText: "" }), current });
    return React.createElement(ModelPanel, { id: "t1", user, fetchModel, retryInterval: RETRY_MS, onModelChange });
  };
  const render = (uid: string) => act(async () => {
    root.render(React.createElement(SWRConfig, { value: swr(cache) }, React.createElement(Editorish, { user: { uid } })));
  });
  const last = () => seen.at(-1)!;
  await render("A");
  await act(async () => { await wait(30); });
  assert.match(last().copy, /A-secret/);
  // B signs in; B's model is still on its way.
  const fromB = seen.length;
  await render("B");
  await act(async () => { await wait(30); });
  assert.ok(seen.slice(fromB).every(r => !/A-secret/.test(r.copy) && r.current === null), "nothing of A's while B waits");
  // B is refused.
  await act(async () => { answerB({ refuse: true }); await wait(30); });
  assert.equal(last().copy, "");
  assert.equal(last().current, null);
  assert.ok(seen.slice(fromB).every(r => !/A-secret/.test(r.copy)));
  assert.match(container.textContent ?? "", /not allowed/);
  await act(async () => root.unmount());

  // And when B has a model of its own, that is what is copied.
  const root2 = createRoot(container);
  seen.length = 0;
  await act(async () => { root2.render(React.createElement(SWRConfig, { value: swr(new Map()) }, React.createElement(Editorish, { user: { uid: "A" } }))); });
  await act(async () => { await wait(30); });
  await act(async () => { root2.render(React.createElement(SWRConfig, { value: swr(new Map()) }, React.createElement(Editorish, { user: { uid: "B" } }))); });
  await act(async () => { answerB({ model: { owner: "B-own" } }); await wait(30); });
  assert.match(last().copy, /B-own/);
  assert.equal(last().current?.identity.audience, "B");
  await act(async () => root2.unmount());
});
