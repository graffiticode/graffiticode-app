// Review of #159 (06d0f2bc): the claim page, mounted. A claim whose ordinary copy completed but
// left survey responses keeps the claim link as their proof, separately from the ordinary token,
// so a remount (no token in the URL) shows the result again rather than "Invalid claim link", and
// neither a remount nor a revisit with the same link copies again.
//
// The page's framework, auth and dialog modules are replaced (below); its own logic, session
// storage and the claim mutation's request and response handling are real.
import test from "node:test";
import { register } from "node:module";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/claim", pretendToBeVisual: true });
const g = globalThis as any;
for (const k of ["window", "document", "navigator", "HTMLElement", "Node", "Event", "CustomEvent", "MouseEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "sessionStorage", "localStorage"]) {
  // jsdom's own: its dispatchEvent takes only its own events, and its storage backs the page's.
  if (!(k in g) || ["window", "document", "Event", "CustomEvent", "MouseEvent", "sessionStorage", "localStorage"].includes(k)) Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

// The router's query for the current mount.
let query: Record<string, string> = {};
const router = { isReady: true, get query() { return query; }, replace: () => Promise.resolve(true), push: () => Promise.resolve(true) };
const user = { uid: "alice", email: "alice@example.test", getToken: async () => "user:alice" };

// The page's framework, auth and dialog modules, replaced by a resolve hook registered here (it
// runs ahead of tsx's, which node:test's module mocks don't). Each stub forwards to __claimPage,
// which this test controls. Relative imports are replaced only when the claim page makes them.
g.__claimPage = {
  useRouter: () => router,
  useGraffiticodeAuth: () => ({ user, loading: false, signInWithEthereum: async () => {} }),
  useEmailSignIn: () => ({ sendCode: async () => {}, verifyAndSignIn: async () => {}, sending: false, verifying: false, emailError: null, codeError: null }),
};
const NULL_COMPONENT = "export default () => null;";
const STUBS: Record<string, string> = {
  "next/router": "export const useRouter = (...a) => globalThis.__claimPage.useRouter(...a);",
  "reactfire": "export const useAuth = () => ({});",
  "firebase/auth": "export const signOut = async () => {};",
  "@graffiticode/auth-react": "export default (...a) => globalThis.__claimPage.useGraffiticodeAuth(...a); export const useEmailSignIn = (...a) => globalThis.__claimPage.useEmailSignIn(...a);",
  "../components/AuthMethodDialog": NULL_COMPONENT,
  "../components/WalletSelectionDialog": NULL_COMPONENT,
  "../components/ConnectAgentInstructions": `${NULL_COMPONENT} export const hostTakesApiKey = () => false; export const parseClientHost = () => "unknown";`,
  "../lib/auth": "export const client = {};",
  "../lib/document-metadata": "export const PageTitle = () => null;",
};
register("data:text/javascript," + encodeURIComponent(`
const stubs = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, next) {
  // tsx may already have added the file's extension to a relative specifier.
  const key = specifier.startsWith(".") ? specifier.replace(/\.(tsx?|jsx?)$/, "") : specifier;
  const relative = key.startsWith(".");
  if (Object.hasOwn(stubs, key) && (!relative || (context.parentURL && new URL(context.parentURL).pathname.endsWith("/pages/claim.tsx")))) {
    return { url: "data:text/javascript," + encodeURIComponent(stubs[key]), shortCircuit: true };
  }
  return next(specifier, context);
}`));

const React = (await import("react")).default;
// The page's JSX relies on Next's automatic runtime; under tsx it compiles to React.createElement.
g.React = React;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { default: Claim } = await import("../pages/claim");
const { SURVEY_CLAIM_KEY } = await import("./claim-survey-proof");

const TOKEN = "claim-link-token-1";
const CLAIM_TOKEN_KEY = "graffiticode:claim-token";

// The claim mutation's responses, and how many times it ran.
let claims = 0;
let respond: () => any = () => ({});
g.fetch = async (url: string, init: any) => {
  if (url === "/api" && String(init?.body).includes("claimFreePlanSession")) {
    claims++;
    return { json: async () => ({ data: { claimFreePlanSession: respond() } }) };
  }
  return { json: async () => ({}) };
};

async function mountPage() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(Claim)); });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  const text = () => container.textContent ?? "";
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(b => b.textContent === label);
    assert.ok(button, `no "${label}" button in: ${text()}`);
    await act(async () => { button!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  };
  return { text, click, unmount: () => act(async () => root.unmount()) };
}

const reset = () => { sessionStorage.clear(); localStorage.clear(); claims = 0; };
const SKIPPED = [{ sourceId: "item-s1", lang: "0182", reason: "survey-response" }, { sourceId: "item-s2", lang: "0182", reason: "survey-response" }];

for (const [name, result, shown] of [
  ["mixed: ordinary items copied, survey responses skipped", { transferred: 1, sessionNamespace: "ws-a", items: [{ id: "new-1", lang: "0175" }], skipped: SKIPPED }, /Saved 1 item/],
  ["survey-only: nothing copied, survey responses skipped", { transferred: 0, sessionNamespace: "ws-a", items: [], skipped: SKIPPED }, /No items copied/],
] as const) {
  test(`${name}: the survey proof survives a remount, the result shows again, and nothing is copied twice`, async () => {
    reset();
    respond = () => result;
    // The token only in session storage (the sign-in remount's state), none in the URL.
    sessionStorage.setItem(CLAIM_TOKEN_KEY, TOKEN);
    query = {};
    const first = await mountPage();
    await first.click("Save to this account");
    assert.equal(claims, 1);
    assert.match(first.text(), shown);
    assert.match(first.text(), /2 survey responses were not copied by this action/);
    await first.unmount();
    // The ordinary token is gone (the copy can't re-run); the survey proof is kept.
    assert.equal(sessionStorage.getItem(CLAIM_TOKEN_KEY), null);
    assert.equal(JSON.parse(sessionStorage.getItem(SURVEY_CLAIM_KEY)!).token, TOKEN);
    // Remount without a token in the URL: the result again, not "Invalid claim link".
    const second = await mountPage();
    assert.doesNotMatch(second.text(), /Invalid claim link/);
    assert.match(second.text(), shown);
    assert.match(second.text(), /2 survey responses were not copied by this action/);
    assert.doesNotMatch(second.text(), /Save to this account/);
    await second.unmount();
    // A revisit with the same link: the same result, still no second copy.
    query = { token: TOKEN };
    const third = await mountPage();
    assert.match(third.text(), shown);
    assert.doesNotMatch(third.text(), /Save to this account/);
    await third.unmount();
    assert.equal(claims, 1);
    assert.equal(JSON.parse(sessionStorage.getItem(SURVEY_CLAIM_KEY)!).token, TOKEN);
  });
}

test("a claim with no survey responses keeps nothing: a remount without a token is an invalid link, as before", async () => {
  reset();
  respond = () => ({ transferred: 1, sessionNamespace: "ws-a", items: [{ id: "new-1", lang: "0175" }], skipped: [] });
  sessionStorage.setItem(CLAIM_TOKEN_KEY, TOKEN);
  query = {};
  const first = await mountPage();
  await first.click("Save to this account");
  assert.match(first.text(), /Saved 1 item/);
  await first.unmount();
  assert.equal(sessionStorage.getItem(SURVEY_CLAIM_KEY), null);
  const second = await mountPage();
  assert.match(second.text(), /Invalid claim link/);
  await second.unmount();
});

test("a new claim link is claimed normally, even with an earlier claim's survey proof kept", async () => {
  reset();
  sessionStorage.setItem(SURVEY_CLAIM_KEY, JSON.stringify({ token: "an-earlier-link", skipped: 1, copied: null }));
  respond = () => ({ transferred: 1, sessionNamespace: "ws-b", items: [{ id: "new-2", lang: "0175" }], skipped: [] });
  query = { token: TOKEN };
  const page = await mountPage();
  assert.match(page.text(), /Save to this account/);
  await page.click("Save to this account");
  assert.equal(claims, 1);
  assert.match(page.text(), /Saved 1 item/);
  await page.unmount();
});
