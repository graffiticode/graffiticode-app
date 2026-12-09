// Console Model · State · Spec, PR A1, mounted: the preview's Form and State
// tabs, the form iframe's message checks, and origin resolution before mount.
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const g = globalThis as any;
for (const k of ["window", "document", "navigator", "HTMLElement", "HTMLIFrameElement", "Node", "Event", "MessageEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  if (!(k in g) || k === "window" || k === "document" || k === "MessageEvent") Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = (await import("react")).default;
// The components' JSX compiles to React.createElement here (the console's
// tsconfig preserves JSX for Next), as in claim-page.test.ts.
g.React = React;
const { createRoot } = await import("react-dom/client");
const { act, useState } = await import("react");
const { SWRConfig } = await import("swr");
const { PublicConfigContext } = await import("./public-config");
const { FormIFrame } = await import("../components/FormIFrame");
const { VerifiedFormFrame } = await import("../components/VerifiedFormFrame");
const { StatePanel, STATE_TEXT, STATE_V2_TEXT } = await import("../components/StatePanel");
const { PreviewTabBar, PreviewTabPanes } = await import("../components/PreviewTabs");
const { usePreviewSnapshot } = await import("../hooks/use-preview-snapshot");
const { useFormForwarding, usePreviewInstance } = await import("../hooks/use-form-forwarding");
const { initialSnapshot, previewContextKey, reduceSnapshot } = await import("./preview-snapshot");

const h = React.createElement;
const FORM_ORIGIN = "https://l0185.test";
const CONFIG = { hosts: { api: "https://api.test" } } as any;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const ctx = { itemId: "item-1", taskId: "task-1", lang: "0185", connectionId: null, audience: "u1", previewRun: 0 };

async function mount(element: any) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (el: any) => act(async () => {
    root.render(h(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, h(PublicConfigContext.Provider, { value: CONFIG }, el)));
  });
  await render(element);
  return { container, render, unmount: () => act(async () => root.unmount()) };
}

const post = (source: any, origin: string, data: unknown) =>
  act(async () => {
    window.dispatchEvent(new (dom.window as any).MessageEvent("message", { data, origin, source }));
  });

const iframeOf = (container: HTMLElement) => container.querySelector("iframe") as HTMLIFrameElement | null;

// ---- the iframe's message checks -------------------------------------------

test("only the iframe's own window, from the verified origin, reaches the inspector", async () => {
  const seen: any[] = [];
  const inspection = { contextKey: "k", origin: { status: "verified", origin: FORM_ORIGIN }, onMessage: (key: string, m: unknown) => seen.push([key, m]) };
  const { container, unmount } = await mount(h(FormIFrame, { accessToken: "t", lang: "0185", id: "task-1", setData: () => {}, onFocus: () => {}, inspection }));
  const frame = iframeOf(container)!.contentWindow;
  await post(frame, FORM_ORIGIN, { type: "data-updated", data: { a: 1 } });
  await post(window, FORM_ORIGIN, { type: "data-updated", data: { a: 2 } }); // wrong source
  await post(frame, "https://evil.test", { type: "data-updated", data: { a: 3 } }); // wrong origin
  await post(frame, FORM_ORIGIN, { type: "item-updated", data: { a: 4 } }); // not a snapshot message
  await post(frame, FORM_ORIGIN, { type: "data-expired", refreshAt: "2026-12-07T00:00:00.000Z" });
  assert.deepEqual(seen, [["k", { type: "data-updated", data: { a: 1 } }], ["k", { type: "data-expired", refreshAt: "2026-12-07T00:00:00.000Z" }]]);
  await unmount();
});

test("an unverified origin inspects nothing and changes no form data", async () => {
  const seen: any[] = [];
  const setData: any[] = [];
  const inspection = { contextKey: "k", origin: { status: "failed", reason: "x" }, onMessage: (_k: string, m: unknown) => seen.push(m) };
  const { container, unmount } = await mount(h(FormIFrame, { accessToken: "t", lang: "0185", id: "task-1", setData: (d: unknown) => setData.push(d), onFocus: () => {}, inspection }));
  await post(iframeOf(container)!.contentWindow, FORM_ORIGIN, { type: "data-updated", data: { a: 1 } });
  assert.deepEqual(seen, []);
  assert.deepEqual(setData, []);
  await unmount();
});

test("a rejected message never reaches setData; a verified one does", async () => {
  const setData: any[] = [];
  const inspection = { contextKey: "k", origin: { status: "verified", origin: FORM_ORIGIN }, onMessage: () => {} };
  const { container, unmount } = await mount(h(FormIFrame, { accessToken: "t", lang: "0185", id: "task-1", setData: (d: unknown) => setData.push(d), onFocus: () => {}, inspection }));
  const frame = iframeOf(container)!.contentWindow;
  // Wrong window, wrong origin: neither the data-updated form nor the form keyed by task id.
  await post(window, FORM_ORIGIN, { type: "data-updated", data: { from: "other window" } });
  await post(frame, "https://evil.test", { type: "data-updated", data: { from: "other origin" } });
  await post(window, FORM_ORIGIN, { "task-1": { from: "other window, keyed" } });
  await post(frame, "https://evil.test", { "task-1": { from: "other origin, keyed" } });
  assert.deepEqual(setData, []);
  await post(frame, FORM_ORIGIN, { type: "data-updated", data: { from: "form" } });
  await post(frame, FORM_ORIGIN, { "task-1": { from: "form, keyed" } });
  assert.deepEqual(setData, [{ from: "form" }, { from: "form, keyed" }]);
  await unmount();
});

// ---- preview identity -------------------------------------------------------

// The form keyed by its preview context, as Gallery keys it.
function KeyedForm({ context, onMessage }: any) {
  const contextKey = previewContextKey(context);
  const inspection = { contextKey, origin: { status: "verified", origin: FORM_ORIGIN }, onMessage };
  return h(FormIFrame, { key: contextKey, accessToken: "t", lang: context.lang, id: context.taskId, setData: () => {}, onFocus: () => {}, inspection });
}

test("a new context mounts a new iframe, and the old document's messages are rejected", async () => {
  const seen: any[] = [];
  const onMessage = (key: string, m: any) => seen.push([key, m.data]);
  const { container, render, unmount } = await mount(h(KeyedForm, { context: ctx, onMessage }));
  const oldFrame = iframeOf(container)!;
  const oldWindow = oldFrame.contentWindow;
  // A copy of the item: the same task, another item.
  const copy = { ...ctx, itemId: "item-2" };
  await render(h(KeyedForm, { context: copy, onMessage }));
  const newFrame = iframeOf(container)!;
  assert.notEqual(newFrame, oldFrame);
  await post(oldWindow, FORM_ORIGIN, { type: "data-updated", data: { from: "old" } });
  await post(newFrame.contentWindow, FORM_ORIGIN, { type: "data-updated", data: { from: "new" } });
  assert.deepEqual(seen, [[previewContextKey(copy), { from: "new" }]]);
  await unmount();
});

// ---- a new document in the same context ---------------------------------------

test("a remount or a reload of the form starts a new frame; the old document's messages carry the old one", async () => {
  const frames: number[] = [];
  const seen: [string, number | undefined][] = [];
  const inspection = {
    contextKey: "k", origin: { status: "verified", origin: FORM_ORIGIN },
    onMessage: (_k: string, m: any, frameId?: number) => seen.push([m.type, frameId]),
    onFrame: (_k: string, frameId: number) => frames.push(frameId),
  };
  const props = { accessToken: "t", lang: "0180", id: "task-1", setData: () => {}, onFocus: () => {}, inspection };
  // The same context in a different place in the tree, as the console's
  // stacked layout puts it: React mounts a new element.
  const { container, render, unmount } = await mount(h("section", null, h(FormIFrame, props)));
  assert.equal(frames.length, 1);
  const first = iframeOf(container)!.contentWindow;
  await post(first, FORM_ORIGIN, { type: "onload", data: {} });
  await post(first, FORM_ORIGIN, { type: "view-status", v: 2, phase: "loading" });
  assert.equal(frames.length, 2);
  assert.deepEqual(seen, [["view-status", frames[1]]]);
  await render(h("article", null, h(FormIFrame, props)));
  assert.equal(frames.length, 3);
  assert.ok(frames[2] > frames[1]);
  const second = iframeOf(container)!.contentWindow;
  await post(second, FORM_ORIGIN, { type: "view-status", v: 2, phase: "loading" });
  // The old element's window no longer reaches the inspector at all.
  await post(first, FORM_ORIGIN, { type: "update-result", v: 2, outcome: "accepted", editSeq: 2, data: {} });
  assert.deepEqual(seen.slice(1), [["view-status", frames[2]]]);
  // A reload inside the same element: its document reports onload again.
  await post(second, FORM_ORIGIN, { type: "onload", data: {} });
  assert.equal(frames.length, 4);
  await unmount();
});

function RemountingPreview({ layout }: { layout: "wide" | "stacked" }) {
  const contextKey = previewContextKey(ctx);
  const { snapshot, inspection } = usePreviewSnapshot(contextKey);
  const form = h(VerifiedFormFrame, {
    key: contextKey,
    apiHost: CONFIG.hosts.api, accessToken: "t", tokenSettled: true, uid: "u1", lang: ctx.lang, id: ctx.taskId, connectionId: null, inspection,
    fetchOrigin: async () => FORM_ORIGIN,
    children: (origin: any) => h(FormIFrame, { accessToken: "t", lang: ctx.lang, id: ctx.taskId, setData: () => {}, onFocus: () => {}, inspection: { contextKey, origin, onMessage: inspection.onMessage, onFrame: inspection.onFrame } }),
  });
  // Same context, different parent: the layout change that remounts the form.
  return h("div", null, layout === "wide" ? h("section", null, form) : h("article", null, form), h(StatePanel, { snapshot, writeText: async () => {} }));
}

test("State follows the remounted form: a fresh load, then its own edit #1", async () => {
  const { container, render, unmount } = await mount(h(RemountingPreview, { layout: "wide" }));
  await act(async () => { await wait(0); });
  const v2 = (m: object) => ({ v: 2, ...m });
  let win = iframeOf(container)!.contentWindow;
  await post(win, FORM_ORIGIN, { type: "onload", data: {} });
  await post(win, FORM_ORIGIN, v2({ type: "view-status", phase: "loaded", editSeq: 0, data: { q: 1 }, errors: [] }));
  await post(win, FORM_ORIGIN, v2({ type: "data-updated", data: { q: 1, response: ["C"] }, editSeq: 2, source: "edit", phase: "loaded" }));
  await post(win, FORM_ORIGIN, v2({ type: "update-result", outcome: "accepted", editSeq: 2, data: { q: 1, response: ["C"] }, errors: [] }));
  assert.match(container.textContent ?? "", new RegExp(STATE_V2_TEXT.accepted(2)));

  await render(h(RemountingPreview, { layout: "stacked" }));
  await act(async () => { await wait(0); });
  assert.doesNotMatch(container.textContent ?? "", new RegExp(STATE_V2_TEXT.accepted(2)));
  win = iframeOf(container)!.contentWindow;
  await post(win, FORM_ORIGIN, { type: "onload", data: {} });
  await post(win, FORM_ORIGIN, v2({ type: "view-status", phase: "loaded", editSeq: 0, data: { q: 1 }, errors: [] }));
  assert.match(container.textContent ?? "", new RegExp(STATE_V2_TEXT.loaded));
  await post(win, FORM_ORIGIN, v2({ type: "data-updated", data: { q: 1, response: ["A"] }, editSeq: 1, source: "edit", phase: "loaded" }));
  await post(win, FORM_ORIGIN, v2({ type: "update-result", outcome: "failed", editSeq: 1, reason: "Failed to fetch" }));
  const text = container.textContent ?? "";
  assert.match(text, new RegExp(STATE_V2_TEXT.rejectedHeadline(1)));
  assert.match(text, /Failed to fetch/);
  assert.match(text, new RegExp(STATE_V2_TEXT.lastAcceptedEarlier.replace(/[()]/g, "\\$&")));
  await unmount();
});

// ---- origin resolution before mount ------------------------------------------

function Preview({ fetchOrigin, tab = "Form", context = ctx }: any) {
  const contextKey = previewContextKey(context);
  const { snapshot, inspection } = usePreviewSnapshot(contextKey);
  const [current, setTab] = useState(tab);
  // Keyed by the context, as Gallery keys the form.
  const form = h(VerifiedFormFrame, {
    key: contextKey,
    apiHost: CONFIG.hosts.api, accessToken: "t", tokenSettled: true, uid: "u1", lang: context.lang, id: context.taskId, connectionId: null, inspection, fetchOrigin,
    children: (origin: any) => h(FormIFrame, { accessToken: "t", lang: context.lang, id: context.taskId, setData: () => {}, onFocus: () => {}, inspection: { contextKey, origin, onMessage: inspection.onMessage } }),
  });
  return h("div", null,
    h(PreviewTabBar, { tab: current, setTab }),
    h(PreviewTabPanes, { tab: current, form, state: h(StatePanel, { snapshot, writeText: async () => {} }) }));
}

const clickTab = (container: HTMLElement, name: string) =>
  act(async () => {
    container.querySelector(`[data-preview-tab="${name}"]`)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });

test("the iframe mounts only once its origin resolves, so a form that reports once is captured", async () => {
  let resolve!: (o: string) => void;
  const calls: any[] = [];
  const fetchOrigin = (args: any) => { calls.push(args); return new Promise<string>(r => { resolve = r; }); };
  const { container, unmount } = await mount(h(Preview, { fetchOrigin, tab: "State" }));
  assert.equal(iframeOf(container), null);
  assert.match(container.textContent ?? "", new RegExp(STATE_TEXT.verifying));
  assert.deepEqual(calls, [{ apiHost: "https://api.test", accessToken: "t", id: "task-1", lang: "0185", connectionId: null }]);
  await act(async () => { resolve(FORM_ORIGIN); await wait(10); });
  const frame = iframeOf(container)!;
  assert.ok(frame);
  assert.match(container.textContent ?? "", new RegExp(STATE_TEXT.waiting));
  // The form's one and only report.
  await post(frame.contentWindow, FORM_ORIGIN, { type: "data-updated", data: { total: 42 } });
  assert.match(container.textContent ?? "", new RegExp(STATE_TEXT.reportedNote.slice(0, 20)));
  assert.match(container.textContent ?? "", /42/);
  await unmount();
});

test("when the origin can't be resolved, Form still mounts and State says it's unverified", async () => {
  const fetchOrigin = async () => { throw new Error("form origin request failed (503)"); };
  const { container, unmount } = await mount(h(Preview, { fetchOrigin, tab: "State" }));
  await act(async () => { await wait(10); });
  const frame = iframeOf(container)!;
  assert.ok(frame);
  await post(frame.contentWindow, FORM_ORIGIN, { type: "data-updated", data: { total: 42 } });
  assert.match(container.textContent ?? "", new RegExp(STATE_TEXT.unverified));
  assert.doesNotMatch(container.textContent ?? "", /42/);
  await unmount();
});

test("switching between Form and State keeps the same iframe, hidden rather than unmounted", async () => {
  const { container, unmount } = await mount(h(Preview, { fetchOrigin: async () => FORM_ORIGIN }));
  await act(async () => { await wait(10); });
  const frame = iframeOf(container)!;
  const formPane = container.querySelector('[data-preview-pane="Form"]') as HTMLElement;
  await clickTab(container, "State");
  assert.equal(iframeOf(container), frame);
  assert.ok(frame.isConnected);
  assert.equal(formPane.style.display, "none");
  assert.ok(container.querySelector('[data-preview-pane="State"]'));
  await clickTab(container, "Form");
  assert.equal(iframeOf(container), frame);
  assert.equal(formPane.style.display, "");
  assert.equal(container.querySelector('[data-preview-pane="State"]'), null);
  await unmount();
});

test("returning to a context whose origin is cached inspects its new form", async () => {
  const calls: string[] = [];
  const fetchOrigin = async (args: any) => { calls.push(args.id); return FORM_ORIGIN; };
  const a = ctx;
  const b = { ...ctx, itemId: "item-2", taskId: "task-2" };
  const { container, render, unmount } = await mount(h(Preview, { fetchOrigin, tab: "State", context: a }));
  await act(async () => { await wait(10); });
  await render(h(Preview, { fetchOrigin, tab: "State", context: b }));
  await act(async () => { await wait(10); });
  // Back to A: its origin comes from the cache, reported in the form's first effect.
  await render(h(Preview, { fetchOrigin, tab: "State", context: a }));
  await act(async () => { await wait(10); });
  assert.deepEqual(calls, ["task-1", "task-2"]);
  assert.match(container.textContent ?? "", new RegExp(STATE_TEXT.waiting));
  await post(iframeOf(container)!.contentWindow, FORM_ORIGIN, { type: "data-updated", data: { back: "in A" } });
  assert.match(container.textContent ?? "", /in A/);
  await post(iframeOf(container)!.contentWindow, FORM_ORIGIN, { type: "data-updated", data: { again: "still A" } });
  assert.match(container.textContent ?? "", /still A/);
  await unmount();
});

// ---- context-bound forwarding --------------------------------------------------

function Forwarder(props: any) {
  useFormForwarding(props);
  return null;
}

const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

const forwarding = () => {
  const compiled: unknown[] = [];
  const posted: unknown[] = [];
  const pending: { resolve: (v: unknown) => void }[] = [];
  const base = {
    enabled: true,
    getTarget: () => ({ window: {}, origin: "https://editor.test" }),
    compile: (data: unknown) => { compiled.push(data); const d = deferred(); pending.push(d); return d.promise; },
    post: (_t: unknown, result: unknown) => posted.push(result),
  };
  return { compiled, posted, pending, base };
};

test("an edit is compiled only in its own instance, and its result posted only while that instance is shown", async () => {
  const { compiled, posted, pending, base } = forwarding();
  const A = "1:A";
  const B = "2:B";
  const fromA = { instance: A, data: { answer: "from A" } };
  // B is shown while A's edit is still held: never compiled against B.
  const { render, unmount } = await mount(h(Forwarder, { ...base, instance: B, entry: fromA }));
  assert.deepEqual(compiled, []);
  // In A: compiled, and posted when it resolves.
  await render(h(Forwarder, { ...base, instance: A, entry: fromA }));
  assert.deepEqual(compiled, [{ answer: "from A" }]);
  await act(async () => { pending[0].resolve("compiled A"); await wait(0); });
  assert.deepEqual(posted, ["compiled A"]);
  // A new edit in A, then B is shown before its compile answers: not posted.
  const fromA2 = { instance: A, data: { answer: "from A, again" } };
  await render(h(Forwarder, { ...base, instance: A, entry: fromA2 }));
  await render(h(Forwarder, { ...base, instance: B, entry: fromA2 }));
  await act(async () => { pending[1].resolve("compiled A again"); await wait(0); });
  assert.deepEqual(posted, ["compiled A"]);
  await unmount();
});

test("returning to an item is a new instance: its earlier edit is not replayed, nor its pending compile posted", async () => {
  // The instances Gallery derives for A, then B, then A again.
  const seen: string[] = [];
  function Instances({ contextKey }: any) { seen.push(usePreviewInstance(contextKey)); return null; }
  const inst = await mount(h(Instances, { contextKey: "A" }));
  await inst.render(h(Instances, { contextKey: "B" }));
  await inst.render(h(Instances, { contextKey: "A" }));
  await inst.unmount();
  const [a1, b1, a2] = [seen[0], seen.find(i => i.endsWith(":B"))!, seen.at(-1)!];
  assert.notEqual(a1, a2);
  assert.notEqual(a1, b1);

  const { compiled, posted, pending, base } = forwarding();
  const fromA1 = { instance: a1, data: { answer: "from the first visit" } };
  const { render, unmount } = await mount(h(Forwarder, { ...base, instance: a1, entry: fromA1 }));
  assert.equal(compiled.length, 1);
  // A → B → A while that compile is pending, with the entry still retained.
  await render(h(Forwarder, { ...base, instance: b1, entry: fromA1 }));
  await render(h(Forwarder, { ...base, instance: a2, entry: fromA1 }));
  // The retained edit is not compiled again for the new visit...
  assert.equal(compiled.length, 1);
  // ...and the first visit's result never reaches the opener, entry retained or cleared.
  await render(h(Forwarder, { ...base, instance: a2, entry: null }));
  await act(async () => { pending[0].resolve("compiled first visit"); await wait(0); });
  assert.deepEqual(posted, []);
  // The new visit's own edit is forwarded.
  await render(h(Forwarder, { ...base, instance: a2, entry: { instance: a2, data: { answer: "second visit" } } }));
  assert.deepEqual(compiled.at(-1), { answer: "second visit" });
  await act(async () => { pending[1].resolve("compiled second visit"); await wait(0); });
  assert.deepEqual(posted, ["compiled second visit"]);
  await unmount();
});

test("a compile still pending when the preview unmounts is not posted", async () => {
  const { posted, pending, base } = forwarding();
  const { unmount } = await mount(h(Forwarder, { ...base, instance: "1:A", entry: { instance: "1:A", data: { answer: 1 } } }));
  await unmount();
  await act(async () => { pending[0].resolve("late"); await wait(0); });
  assert.deepEqual(posted, []);
});

test("nothing is compiled without a window that asked for it", async () => {
  const compiled: unknown[] = [];
  const props = {
    instance: "A",
    entry: { instance: "A", data: { answer: 1 } },
    enabled: true,
    compile: async (d: unknown) => { compiled.push(d); },
    post: () => {},
  };
  const { render, unmount } = await mount(h(Forwarder, { ...props, getTarget: () => ({ window: null, origin: "https://editor.test" }) }));
  await render(h(Forwarder, { ...props, entry: { ...props.entry }, getTarget: () => ({ window: {}, origin: null }) }));
  assert.deepEqual(compiled, []);
  await unmount();
});

// ---- what State says ----------------------------------------------------------

const snapshotWith = (...messages: unknown[]) => {
  let s = reduceSnapshot(initialSnapshot("k"), { type: "origin", contextKey: "k", origin: { status: "verified", origin: FORM_ORIGIN } });
  for (const message of messages) s = reduceSnapshot(s, { type: "message", contextKey: "k", message, receivedAt: 0 });
  return s;
};

test("State claims no more than the form reported", async () => {
  const waiting = await mount(h(StatePanel, { snapshot: snapshotWith() }));
  assert.match(waiting.container.textContent ?? "", new RegExp(STATE_TEXT.waiting));
  await waiting.unmount();

  // The View's first report is {} before its load: shown as reported, never as "empty data".
  const empty = await mount(h(StatePanel, { snapshot: snapshotWith({ type: "data-updated", data: {} }) }));
  const text = empty.container.textContent ?? "";
  assert.match(text, new RegExp(STATE_TEXT.reportedNote.slice(0, 20)));
  assert.equal(empty.container.querySelector("[data-state-raw]")?.textContent, "{}");
  // Neither "empty" nor "waiting": a reported value, whatever it is.
  assert.doesNotMatch(text, /empty|no data/i);
  await empty.unmount();

  const expired = await mount(h(StatePanel, { snapshot: snapshotWith({ type: "data-updated", data: { a: 1 } }, { type: "data-expired", refreshAt: "2026-12-07T00:00:00.000Z" }) }));
  assert.match(expired.container.textContent ?? "", /Presentation expired at 2026-12-07T00:00:00.000Z/);
  await expired.unmount();
});

test("Copy JSON copies the snapshot itself", async () => {
  const copied: string[] = [];
  const data = { rows: [{ name: "a", n: 1 }], total: 1 };
  const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith({ type: "data-updated", data }), writeText: async (t: string) => { copied.push(t); } }));
  const button = [...container.querySelectorAll("button")].find(b => b.textContent === "Copy JSON")!;
  await act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await wait(0); });
  assert.deepEqual(copied, [JSON.stringify(data, null, 2)]);
  await unmount();
});

// ---- protocol v2 (PR A3) -------------------------------------------------------

const v2 = {
  status: (phase: string, extra: object = {}) => ({ type: "view-status", v: 2, phase, ...extra }),
  updated: (data: unknown, editSeq: number, source: string) => ({ type: "data-updated", v: 2, data, version: 0, editSeq, source, phase: "loaded" }),
  result: (outcome: string, editSeq: number, extra: object = {}) => ({ type: "update-result", v: 2, outcome, editSeq, ...extra }),
};
const loadedV2 = [v2.status("loading"), v2.updated({}, 0, "initial"), v2.status("loaded", { editSeq: 0, data: { total: 1 }, errors: [] })];
const textOf = (c: HTMLElement) => c.textContent ?? "";

test("v2: each status reads as what the form reported, and nothing claims it was stored", async () => {
  const cases: Array<[unknown[], RegExp[]]> = [
    [[v2.status("loading")], [new RegExp(STATE_V2_TEXT.loading)]],
    [[v2.status("loading"), v2.status("loaded", { editSeq: 0, data: {}, errors: [] })], [new RegExp(STATE_V2_TEXT.loadedEmpty), /\{\}/]],
    [[v2.status("loading"), v2.status("loaded", { editSeq: 0, data: null, errors: [] })], [new RegExp(STATE_V2_TEXT.loadedEmpty), /null/]],
    [[v2.status("loading"), v2.status("load-failed", { reason: "token expired" })], [new RegExp(STATE_V2_TEXT.loadFailed), /token expired/]],
    [[v2.status("loading"), v2.status("load-diagnostics", { errors: [{ message: "Error in HD operation", from: 3, to: 5 }] })], [new RegExp(STATE_V2_TEXT.loadDiagnostics), /\[3–5\] Error in HD operation/]],
    [[...loadedV2, { type: "data-expired", refreshAt: "2026-12-07T00:00:00.000Z" }], [new RegExp(STATE_V2_TEXT.loaded), /Presentation expired at 2026-12-07T00:00:00.000Z/]],
  ];
  for (const [messages, patterns] of cases) {
    const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith(...messages) }));
    for (const p of patterns) assert.match(textOf(container), p, JSON.stringify(messages.at(-1)));
    assert.doesNotMatch(textOf(container), /stored|saved/i);
    // v2 never falls back to the v1 wording.
    assert.doesNotMatch(textOf(container), new RegExp(STATE_TEXT.reportedNote.slice(0, 20)));
    await unmount();
  }
});

test("v2: a warning-only load shows the data and its warnings", async () => {
  const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith(v2.status("loading"), v2.status("loaded", { editSeq: 0, data: { total: 1 }, errors: [{ message: "unused column", severity: "warning" }] })) }));
  assert.match(textOf(container), new RegExp(STATE_V2_TEXT.loaded));
  assert.match(textOf(container), /warning: unused column/);
  await unmount();
});

test("v2: a pending edit is shown above the last accepted data, each labeled", async () => {
  const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith(...loadedV2, v2.updated({ total: 7 }, 1, "edit")) }));
  const edit = container.querySelector('[data-state-edit="pending"]')!;
  const accepted = container.querySelector('[data-state-accepted="0"]')!;
  assert.match(textOf(container), new RegExp(STATE_V2_TEXT.pending(1).replace(/[()]/g, "\\$&")));
  assert.match(edit.textContent ?? "", /7/);
  assert.match(accepted.textContent ?? "", new RegExp(STATE_V2_TEXT.lastAccepted(0)));
  assert.ok(edit.compareDocumentPosition(accepted) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, "pending is shown first");
  await unmount();
});

test("v2: a rejected edit shows why, and the last accepted data as earlier data", async () => {
  for (const [outcome, why] of [[v2.result("diagnostics", 1, { errors: [{ message: "not a number", from: 4, to: 6 }] }), /\[4–6\] not a number/], [v2.result("failed", 1, { reason: "network down" }), /network down/]] as const) {
    const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith(...loadedV2, v2.updated({ total: "x" }, 1, "edit"), outcome) }));
    assert.match(textOf(container), new RegExp(STATE_V2_TEXT.rejectedHeadline(1)));
    assert.match(textOf(container), why);
    assert.match(container.querySelector('[data-state-edit="rejected"]')!.textContent ?? "", new RegExp(STATE_V2_TEXT.rejected(1)));
    assert.match(container.querySelector('[data-state-accepted="0"]')!.textContent ?? "", new RegExp(STATE_V2_TEXT.lastAcceptedEarlier.replace(/[()]/g, "\\$&")));
    await unmount();
  }
});

test("v2: an accepted edit replaces the pending one", async () => {
  const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith(...loadedV2, v2.updated({ total: 7 }, 1, "edit"), v2.result("accepted", 1, { data: { total: 7, doubled: 14 }, errors: [] })) }));
  assert.match(textOf(container), new RegExp(STATE_V2_TEXT.accepted(1)));
  assert.equal(container.querySelector("[data-state-edit]"), null);
  assert.match(textOf(container), /14/);
  await unmount();
});

test("v2: Copy JSON copies what State shows first", async () => {
  const copied: string[] = [];
  const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith(...loadedV2, v2.updated({ total: 7 }, 1, "edit")), writeText: async (t: string) => { copied.push(t); } }));
  const button = [...container.querySelectorAll("button")].find(b => b.textContent === "Copy JSON")!;
  await act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await wait(0); });
  assert.deepEqual(copied, [JSON.stringify({ total: 7 }, null, 2)]);
  await unmount();
});

test("v2 through the verified iframe: loading, loaded, a pending edit, then accepted", async () => {
  const { container, unmount } = await mount(h(Preview, { fetchOrigin: async () => FORM_ORIGIN, tab: "State" }));
  await act(async () => { await wait(10); });
  const frame = iframeOf(container)!;
  const send = (m: unknown) => post(frame.contentWindow, FORM_ORIGIN, m);
  await send({ type: "onload", data: {} });
  await send(v2.status("loading"));
  await send(v2.updated({}, 0, "initial"));
  assert.match(textOf(container), new RegExp(STATE_V2_TEXT.loading));
  await send(v2.status("loaded", { editSeq: 0, data: { total: 1 }, errors: [] }));
  assert.match(textOf(container), new RegExp(STATE_V2_TEXT.loaded));
  await send(v2.updated({ total: 2 }, 1, "edit"));
  assert.match(textOf(container), /Pending edit #1/);
  // From another origin: ignored.
  await post(frame.contentWindow, "https://evil.test", v2.result("accepted", 1, { data: { total: 999 }, errors: [] }));
  assert.doesNotMatch(textOf(container), /999/);
  await send(v2.result("accepted", 1, { data: { total: 2 }, errors: [] }));
  assert.match(textOf(container), new RegExp(STATE_V2_TEXT.accepted(1)));
  await unmount();
});

test("a v1 form keeps the v1 wording", async () => {
  const { container, unmount } = await mount(h(Preview, { fetchOrigin: async () => FORM_ORIGIN, tab: "State" }));
  await act(async () => { await wait(10); });
  await post(iframeOf(container)!.contentWindow, FORM_ORIGIN, { type: "data-updated", data: { total: 3 } });
  assert.match(textOf(container), new RegExp(STATE_TEXT.reportedNote.slice(0, 20)));
  assert.doesNotMatch(textOf(container), /accepted|Pending edit/);
  await unmount();
});

test("v2: loaded, then loading again: the loading headline, and the retained data as Earlier data", async () => {
  const { container, unmount } = await mount(h(StatePanel, { snapshot: snapshotWith(...loadedV2, v2.status("loading")) }));
  assert.match(container.querySelector("[data-state-headline-text]")!.textContent ?? "", new RegExp(STATE_V2_TEXT.loading));
  assert.doesNotMatch(textOf(container), new RegExp(STATE_V2_TEXT.loaded));
  const accepted = container.querySelector('[data-state-accepted="0"]')!;
  assert.match(accepted.textContent ?? "", new RegExp(STATE_V2_TEXT.earlier));
  assert.match(accepted.textContent ?? "", /total/);
  await unmount();
});
