// The claim page's note on survey responses saved without a session of their own, mounted.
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
const { default: ClaimSessionNote, claimSessionText } = await import("../components/ClaimSessionNote");

async function render(withoutSession: number) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(ClaimSessionNote, { withoutSession })); });
  const text = container.querySelector('[role="note"]')?.textContent ?? null;
  await act(async () => root.unmount());
  return text;
}

test("nothing is shown when every survey response kept its session", async () => {
  assert.equal(await render(0), null);
  assert.equal(claimSessionText(-1), null);
  assert.equal(claimSessionText(2.5), null);
});

test("singular and plural, saying they can't be revised and what to do instead", async () => {
  assert.equal(await render(1), "1 survey response was saved as it was, without a session of its own (an older copy, or no session), so it can't be revised. To answer again, start a new response.");
  assert.match((await render(3))!, /^3 survey responses were saved as they were, without a session of their own .* so they can't be revised\./);
});
