// The claim page's report of survey responses a claim left in the workspace, mounted.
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
const { default: ClaimSkippedNote, claimSkippedText } = await import("../components/ClaimSkippedNote");

async function render(count: number) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(ClaimSkippedNote, { count })); });
  const text = container.querySelector('[role="note"]')?.textContent ?? null;
  await act(async () => root.unmount());
  return text;
}

test("nothing is shown when no survey response was skipped", async () => {
  assert.equal(await render(0), null);
  assert.equal(claimSkippedText(-1), null);
  assert.equal(claimSkippedText(1.5), null);
});

test("skipped survey responses are reported, singular and plural, with what happens to them", async () => {
  const one = await render(1);
  assert.match(one!, /^1 survey response was not copied by this action\./);
  assert.match(one!, /continued to your account separately, never copied/);
  assert.match((await render(3))!, /^3 survey responses were not copied by this action\./);
});
