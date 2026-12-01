// The claim page, mounted (docs/respondent-sessions-transition.md): after a claim, survey
// responses saved without a session of their own are reported, and ones that kept their session
// need no note; the page asks for the claim's session report.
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

const TOKEN = "claim-link-token-1";

let requests: string[] = [];
let respond: () => any = () => ({});
g.fetch = async (url: string, init: any) => {
  if (url === "/api" && String(init?.body).includes("claimFreePlanSession")) {
    requests.push(String(init.body));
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

const claimWith = async (sessions: Array<{ id: string; sourceId: string; disposition: string }>) => {
  sessionStorage.clear();
  requests = [];
  respond = () => ({ transferred: 1 + sessions.length, sessionNamespace: "ws-a", items: [{ id: "new-1", lang: "0182" }], sessions });
  query = { token: TOKEN };
  const page = await mountPage();
  await page.click("Save to this account");
  const text = page.text();
  await page.unmount();
  return text;
};

test("survey responses saved without a session of their own are reported", async () => {
  const text = await claimWith([
    { id: "n1", sourceId: "s1", disposition: "session-kept" },
    { id: "n2", sourceId: "s2", disposition: "historical-copy" },
    { id: "n3", sourceId: "s3", disposition: "sessionless" },
  ]);
  assert.match(text, /Saved 1 item/);
  assert.match(text, /2 survey responses were saved as they were, without a session of their own/);
  assert.match(text, /start a new response/);
  assert.match(requests[0], /sessions \{ id sourceId disposition \}/);
});

test("survey responses that kept their session, or none at all, need no note", async () => {
  for (const sessions of [[{ id: "n1", sourceId: "s1", disposition: "session-kept" }], []]) {
    const text = await claimWith(sessions);
    assert.match(text, /Saved 1 item/);
    assert.doesNotMatch(text, /without a session/);
  }
});
