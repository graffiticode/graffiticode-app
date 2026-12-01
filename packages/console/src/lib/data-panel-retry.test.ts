// Error handling 3d (review of #153): the Data tab, mounted. A failed request
// is said in the banner, and automatic retries follow the failure's recovery:
// only retry-same-key is retried, at most AUTOMATIC_RETRY_LIMIT times.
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
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { SWRConfig } = await import("swr");
const { DataPanel } = await import("../components/DataPanel");
const { AUTOMATIC_RETRY_LIMIT } = await import("@graffiticode-app/core/lib/compile-problems");

const RETRY_MS = 5;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
// A GraphQL failure as graphql-request throws it: the response's errors, with extensions.
const clientError = (message: string, extensions: unknown) => Object.assign(new Error(`${message}: {"response":{}}`), { response: { errors: [{ message, extensions }] } });

async function mount(fetchData: (p: any) => Promise<any>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const failures: any[] = [];
  await act(async () => {
    root.render(React.createElement(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0, revalidateOnFocus: false, errorRetryInterval: RETRY_MS } },
      React.createElement(DataPanel, { id: "t1", user: { uid: "u" }, fetchData, retryInterval: RETRY_MS, onRequestFailure: (f: any) => failures.push(f) })));
  });
  // Long enough for every retry the limit allows (exponential from RETRY_MS).
  await act(async () => { await wait(RETRY_MS * 2 ** (AUTOMATIC_RETRY_LIMIT + 1) + 200); });
  return { container, failures, unmount: () => act(async () => root.unmount()) };
}

const counted = (fail: () => unknown) => {
  const calls = { n: 0 };
  return { calls, fetchData: async () => { calls.n++; throw fail(); } };
};

test("recovery none: one request, no automatic retry, no Retry button, and the banner says so", async () => {
  const { calls, fetchData } = counted(() => clientError("permission denied", { version: 1, category: "permission", recovery: { action: "none", operation: null } }));
  const { container, failures, unmount } = await mount(fetchData);
  assert.equal(calls.n, 1);
  assert.match(container.textContent ?? "", /The latest data couldn't be loaded\. permission denied/);
  assert.equal(container.querySelector("button"), null);
  assert.equal(failures.at(-1)?.message, "permission denied");
  await unmount();
});

test("reauthenticate: one request, no automatic retry", async () => {
  const { calls, fetchData } = counted(() => clientError("token expired", { version: 1, category: "authentication", recovery: { action: "reauthenticate", operation: null } }));
  const { container, unmount } = await mount(fetchData);
  assert.equal(calls.n, 1);
  assert.match(container.textContent ?? "", /Sign in again, then reload\./);
  await unmount();
});

test("no recovery (a network error): no automatic retry, but Retry is offered and re-reads once", async () => {
  const { calls, fetchData } = counted(() => new TypeError("Failed to fetch"));
  const { container, unmount } = await mount(fetchData);
  assert.equal(calls.n, 1);
  const retry = container.querySelector("button");
  assert.equal(retry?.textContent, "Retry");
  await act(async () => { retry!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await wait(50); });
  assert.equal(calls.n, 2);
  await unmount();
});

test("retry-same-key: retried automatically, at most the limit", async () => {
  const { calls, fetchData } = counted(() => clientError("the data service didn't answer", { version: 1, category: "unavailable", recovery: { action: "retry-same-key", operation: null } }));
  const { unmount } = await mount(fetchData);
  assert.equal(calls.n, 1 + AUTOMATIC_RETRY_LIMIT);
  await unmount();
});

test("a successful null answer is data, not a failure: no banner", async () => {
  const calls = { n: 0 };
  const { container, failures, unmount } = await mount(async () => { calls.n++; return null; });
  assert.equal(calls.n, 1);
  assert.doesNotMatch(container.textContent ?? "", /couldn't be loaded/);
  assert.ok(failures.every(f => f === null));
  await unmount();
});
