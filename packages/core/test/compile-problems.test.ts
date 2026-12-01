// Error handling 3d: what the console shows for a compile's diagnostics and a failed request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnosticOf, diagnosticsOf, isPositioned, isBlocking, hasBlocking, requestFailureOf, nextStepOf } from "../src/lib/compile-problems.js";

test("a diagnostic keeps its fields of the expected shapes, and nothing else", () => {
  const recovery = { action: "change-connection", operation: null };
  assert.deepEqual(diagnosticOf({ message: "denied", from: -1, to: -1, code: "not-granted", reason: "not-granted", category: "permission", severity: "error", recovery, status: 403, secret: "x" }),
    { message: "denied", from: -1, to: -1, code: "not-granted", reason: "not-granted", category: "permission", severity: "error", recovery });
  // Malformed fields are dropped, not passed through.
  assert.deepEqual(diagnosticOf({ message: "m", from: "3", to: 5, code: "has spaces", reason: "Not A Reason", category: "nope", severity: "<b>", recovery: { action: "rm" } }),
    { message: "m", from: 3, to: 5 });
  assert.deepEqual(diagnosticOf("bare"), { message: "bare", from: -1, to: -1 });
  assert.deepEqual(diagnosticsOf([null, { message: "a", from: 1.5 }]), [{ message: "a", from: -1, to: -1 }]);
  assert.deepEqual(diagnosticsOf("not a list"), []);
});

test("a diagnostic without a position is kept, for the banner", () => {
  const [lost, marked] = diagnosticsOf([{ message: "the compile's answer was lost", from: -1, to: -1 }, { message: "x", from: 0, to: 2 }]);
  assert.equal(isPositioned(lost), false);
  assert.equal(isPositioned(marked), true);
});

test("warnings and notes don't block; anything else does, including no severity", () => {
  assert.equal(isBlocking({ severity: "warning" }), false);
  assert.equal(isBlocking({ severity: "info" }), false);
  assert.equal(isBlocking({ severity: "error" }), true);
  assert.equal(isBlocking({}), true);
  assert.equal(isBlocking("a bare string"), true);
  assert.equal(hasBlocking([{ severity: "warning" }]), false);
  assert.equal(hasBlocking([{ severity: "warning" }, { message: "x" }]), true);
  assert.equal(hasBlocking(null), false);
});

test("a failed request: from a GraphQL error's extensions, with its next step from the recovery", () => {
  const clientError = (extensions: unknown) => ({ message: 'token expired: {"response":{"errors":[...]}}', response: { errors: [{ message: "token expired", extensions }] } });
  assert.deepEqual(requestFailureOf(clientError({ version: 1, reason: "token-expired", category: "authentication", recovery: { action: "reauthenticate", operation: null } })),
    { message: "token expired", reason: "token-expired", category: "authentication", recovery: { action: "reauthenticate", operation: null }, next: "Sign in again, then reload.", canRetry: false });
  const busy = requestFailureOf(clientError({ category: "unavailable", recovery: { action: "retry-same-key", operation: null } }));
  assert.equal(busy.canRetry, true);
  // `none`: no automatic retry, and no Retry button.
  const none = requestFailureOf(clientError({ category: "unavailable", recovery: { action: "none", operation: null } }));
  assert.deepEqual([none.next, none.canRetry], [null, false]);
});

test("a failed request with no recovery (a network error, a plain error) may be re-read", () => {
  const network = requestFailureOf(new TypeError("Failed to fetch"));
  assert.deepEqual(network, { message: "Failed to fetch", next: null, canRetry: true });
  // graphql-request's message carries the whole response after the first line; it isn't shown.
  assert.equal(requestFailureOf({ message: 'Bad: {"response":{"secret":1}}' }).message, "Bad");
  assert.equal(requestFailureOf(undefined).message, "The data couldn't be loaded.");
});

test("each recovery has a next step; unknown actions are none", () => {
  for (const action of ["retry-same-key", "read-existing", "reauthenticate", "change-connection", "edit-source", "supply-input", "reconcile", "repair"]) {
    assert.equal(typeof nextStepOf({ action, operation: null } as any).text, "string", action);
  }
  assert.deepEqual(nextStepOf({ action: "none", operation: null }), { text: null, retry: false });
  assert.deepEqual(nextStepOf(null), { text: null, retry: false });
});
