// Error handling 3d: the banner for what can't be marked in the code.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProblemBanner } from "../components/ProblemBanner";
import { diagnosticsOf, isPositioned, requestFailureOf } from "@graffiticode-app/core/lib/compile-problems";

const render = (props: Parameters<typeof ProblemBanner>[0]) => renderToStaticMarkup(React.createElement(ProblemBanner, props));

test("nothing to say: no banner", () => {
  assert.equal(render({}), "");
});

test("a diagnostic without a position is shown, with the next step from its recovery", () => {
  const unplaced = diagnosticsOf([
    { message: "The compile's answer was lost.", from: -1, to: -1, recovery: { action: "retry-same-key", operation: null } },
    { message: "Undefined reference 'foo'.", from: 0, to: 3 },
  ]).filter(d => !isPositioned(d));
  const html = render({ diagnostics: unplaced });
  assert.match(html, /The compile&#x27;s answer was lost\./);
  assert.match(html, /Try again in a moment\./);
  assert.doesNotMatch(html, /Undefined reference/);
  assert.match(html, /role="alert"/);
});

test("a warning is shown as a status, not an alert", () => {
  const html = render({ diagnostics: diagnosticsOf([{ message: "deprecated", from: -1, to: -1, severity: "warning" }]) });
  assert.match(html, /role="status"/);
  assert.doesNotMatch(html, /role="alert"/);
});

test("a failed request is said explicitly, beside the earlier data, with Retry only where the recovery allows", () => {
  const reauth = requestFailureOf({ response: { errors: [{ message: "token expired", extensions: { category: "authentication", recovery: { action: "reauthenticate", operation: null } } }] } });
  const html = render({ requestFailure: reauth, showingEarlierData: true, onRetry: () => {} });
  assert.match(html, /The latest data couldn&#x27;t be loaded\./);
  assert.match(html, /token expired/);
  assert.match(html, /Showing the data loaded before/);
  assert.match(html, /Sign in again, then reload\./);
  assert.doesNotMatch(html, /Retry/);

  const network = requestFailureOf(new TypeError("Failed to fetch"));
  assert.match(render({ requestFailure: network, onRetry: () => {} }), />Retry</);
  // Without a retry handler there is no button, whatever the recovery.
  assert.doesNotMatch(render({ requestFailure: network }), /Retry/);
  const none = requestFailureOf({ response: { errors: [{ message: "gone", extensions: { recovery: { action: "none", operation: null } } }] } });
  assert.doesNotMatch(render({ requestFailure: none, onRetry: () => {} }), /Retry/);
});
