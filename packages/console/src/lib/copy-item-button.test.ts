// Review of #157: the item menu's "Make a copy", mounted. A survey response's refusal is shown in
// the menu with its own message (without the server's prefix); any other failure is shown as a
// generic message, never the raw error; a successful copy closes the menu.
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const g = globalThis as any;
for (const k of ["window", "document", "navigator", "HTMLElement", "Node", "Event", "MouseEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  if (!(k in g) || k === "window" || k === "document") Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const React = (await import("react")).default;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { default: CopyItemButton } = await import("../components/CopyItemButton");
const { COPY_FAILED, copyFailureMessage } = await import("./copy-feedback");

// A GraphQL failure as graphql-request throws it.
const gqlError = (message: string, extensions?: unknown) => Object.assign(new Error(`${message}: {"response":{}}`), { response: { errors: [{ message, extensions }] } });
const REFUSAL = "This survey response's program isn't one survey in the supported form, so a fresh copy can't be made from it. Nothing was copied. (the item changed since it was shown)";

async function mount(onCopy: () => Promise<any>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let copied = 0;
  await act(async () => { root.render(React.createElement(CopyItemButton, { onCopy, onCopied: () => { copied++; } })); });
  const click = () => act(async () => { container.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  return { container, click, copied: () => copied, alert: () => container.querySelector('[role="alert"]')?.textContent ?? null, unmount: () => act(async () => root.unmount()) };
}

const quiet = async (fn: () => Promise<void>) => { const e = console.error; console.error = () => {}; try { await fn(); } finally { console.error = e; } };

test("a survey response's refusal is shown in the menu, without the server's prefix", async () => {
  await quiet(async () => {
    const m = await mount(() => Promise.reject(gqlError(`Failed to create item: ${REFUSAL}`, { code: "conflict", conflictReason: "respondent-copy-unsupported" })));
    await m.click();
    assert.equal(m.alert(), REFUSAL);
    assert.equal(m.copied(), 0);
    await m.unmount();
  });
});

test("any other failure shows a generic message, never the raw error", async () => {
  await quiet(async () => {
    for (const err of [gqlError("Failed to create item: Firestore DEADLINE_EXCEEDED at users/alice/items", { code: "internal" }), new Error("socket hang up"), gqlError("x", { conflictReason: "item_changed" })]) {
      const m = await mount(() => Promise.reject(err));
      await m.click();
      assert.equal(m.alert(), COPY_FAILED);
      await m.unmount();
    }
  });
});

test("a successful copy closes the menu and shows nothing; a retry clears an earlier refusal", async () => {
  let fail = true;
  await quiet(async () => {
    const m = await mount(() => (fail ? Promise.reject(gqlError(`Failed to create item: ${REFUSAL}`, { conflictReason: "respondent-copy-unsupported" })) : Promise.resolve({ id: "new-item" })));
    await m.click();
    assert.equal(m.alert(), REFUSAL);
    fail = false;
    await m.click();
    assert.equal(m.alert(), null);
    assert.equal(m.copied(), 1);
    await m.unmount();
  });
});

test("copyFailureMessage: only a respondent reason's own message is shown", () => {
  assert.equal(copyFailureMessage(gqlError("Failed to create item: Nothing was copied.", { conflictReason: "respondent-session-copy-unsupported" })), "Nothing was copied.");
  assert.equal(copyFailureMessage(gqlError("Failed to create item: ", { conflictReason: "respondent-copy-unsupported" })), COPY_FAILED);
  assert.equal(copyFailureMessage(undefined), COPY_FAILED);
});

// Review of 404c2039: the console privacy contract. graphql-request's ClientError carries the
// request's variables (the item's chat transcript in `help`) in its message and its `request`.
test("a failed copy logs only a fixed reason, never the error or the request's variables", async () => {
  const { ClientError } = await import("graphql-request");
  const SECRET = "I pick parks because my address is 12 Elm St";
  const variables = { lang: "0182", taskId: "t1", help: JSON.stringify([{ role: "user", content: SECRET }]), sourceItemId: "item-a" };
  const cases: Array<[any, string]> = [
    [new ClientError({ errors: [{ message: `Failed to create item: ${REFUSAL}`, extensions: { conflictReason: "respondent-copy-unsupported" } }] as any, status: 200 }, { query: "mutation", variables }), "respondent-copy-unsupported"],
    [new ClientError({ errors: [{ message: "Failed to create item: boom", extensions: { code: "internal" } }] as any, status: 200 }, { query: "mutation", variables }), "failed"],
  ];
  for (const [err, reason] of cases) {
    assert.ok(String(err.message).includes(SECRET), "the raw error does carry the transcript");
    const logged: unknown[][] = [];
    const e = console.error;
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      const m = await mount(() => Promise.reject(err));
      await m.click();
      assert.ok(!(m.alert() ?? "").includes(SECRET));
      await m.unmount();
    } finally {
      console.error = e;
    }
    assert.deepEqual(logged, [["Failed to copy item", { reason }]]);
  }
});
