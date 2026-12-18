// I4 option C (owner decision 2026-12-18): a staged candidate's relay names its
// own tag, and only its own; everything else gets the public origin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ownTagOrigin, relayOrigin, CANDIDATE_TAG_DOMAIN_ENV } from "../src/lib/relay-origin.js";

const CONSOLE = "https://console.graffiticode.org";
const APP = "https://app.graffiticode.org";
const TAG = "https://rmxzzzzz1-abc123---console-cfdwwd7ega-uc.a.run.app";
const candidate = {
  K_SERVICE: "console",
  K_REVISION: "console-rmxzzzzz1-abc123",
  [CANDIDATE_TAG_DOMAIN_ENV]: "console-cfdwwd7ega-uc.a.run.app",
};
const appCandidate = {
  K_SERVICE: "app",
  K_REVISION: "app-rmxzzzzz1-abc123",
  [CANDIDATE_TAG_DOMAIN_ENV]: "app-cfdwwd7ega-uc.a.run.app",
};

test("a candidate reached at its own tag names that tag", () => {
  assert.equal(ownTagOrigin(candidate), TAG);
  assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: new URL(TAG).host, env: candidate }), TAG);
  // Hosts are case-insensitive.
  assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: new URL(TAG).host.toUpperCase(), env: candidate }), TAG);
  assert.equal(
    relayOrigin({ canonical: APP, requestHost: "rmxzzzzz1-abc123---app-cfdwwd7ega-uc.a.run.app", env: appCandidate }),
    "https://rmxzzzzz1-abc123---app-cfdwwd7ega-uc.a.run.app",
  );
});

test("the same revision reached at its public host names the public origin", () => {
  assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: "console.graffiticode.org", env: candidate }), CONSOLE);
  assert.equal(relayOrigin({ canonical: `${CONSOLE}/some/path`, requestHost: "console.graffiticode.org", env: candidate }), CONSOLE);
  // The service's own untagged run.app URL is not an alias.
  assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: "console-cfdwwd7ega-uc.a.run.app", env: candidate }), CONSOLE);
});

test("no other Host selects a destination", () => {
  for (const host of [
    "evil.example",
    "rmxothert-000000---console-cfdwwd7ega-uc.a.run.app", // another revision's tag
    "rmxzzzzz1-abc123---app-cfdwwd7ega-uc.a.run.app", // the same tag on another service
    "rmxzzzzz1-abc123---console-cfdwwd7ega-uc.a.run.app:443", // with a port
    "rmxzzzzz1-abc123---console-cfdwwd7ega-uc.a.run.app.evil.example",
    "x.rmxzzzzz1-abc123---console-cfdwwd7ega-uc.a.run.app",
    "",
  ]) assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: host, env: candidate }), CONSOLE, host);
  assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: undefined, env: candidate }), CONSOLE);
  assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: null, env: candidate }), CONSOLE);
});

test("without the runtime identity and the configured domain, always the public origin", () => {
  const host = new URL(TAG).host;
  assert.equal(ownTagOrigin({}), null);
  assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: host, env: {} }), CONSOLE);
  for (const missing of ["K_SERVICE", "K_REVISION", CANDIDATE_TAG_DOMAIN_ENV]) {
    const env: Record<string, string | undefined> = { ...candidate, [missing]: undefined };
    assert.equal(relayOrigin({ canonical: CONSOLE, requestHost: host, env }), CONSOLE, missing);
  }
});

test("a configured domain must be this service's own run.app domain", () => {
  for (const domain of [
    "app-cfdwwd7ega-uc.a.run.app", // another service
    "console.graffiticode.org",
    "console-cfdwwd7ega-uc.a.run.app.evil.example",
    "console-cfdwwd7ega-uc.run.app",
    "console-cfdwwd7ega-uc.a.run.app/",
    "Console-cfdwwd7ega-uc.a.run.app",
    "console--evil.a.run.app.x",
  ]) assert.equal(ownTagOrigin({ ...candidate, [CANDIDATE_TAG_DOMAIN_ENV]: domain }), null, domain);
});

test("a revision not named <service>-<tag> has no alias", () => {
  for (const revision of ["app-rmxzzzzz1-abc123", "console", "console-", "consolex-rmx", "console-RMX", "console-a---b", "console-tag-"]) {
    assert.equal(ownTagOrigin({ ...candidate, K_REVISION: revision }), null, revision);
  }
  assert.equal(ownTagOrigin({ ...candidate, K_SERVICE: "Console" }), null);
  // Cloud Run's tag URL is one DNS label; an alias that couldn't exist is refused.
  assert.equal(ownTagOrigin({ ...candidate, K_REVISION: `console-${"a".repeat(40)}` }), null);
});
