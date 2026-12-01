// Error handling 3e: which failed verifications code repair may act on, and
// the failure a stopped repair records.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnosticOrigin, repairable, repairStopFailure, verificationOrigin } from "../src/lib/code-generation/repair-gate.js";

const source = { message: "Undefined reference 'foo'.", from: 0, to: 3 };

test("the envelope's lost or refused flag decides before any diagnostic", () => {
  assert.equal(verificationOrigin({ responseLost: true, errors: [{ message: "lost", from: -1, to: -1 }] }), "request");
  assert.equal(verificationOrigin({ refused: true, errors: [source] }), "request");
  assert.equal(verificationOrigin({ responseLost: true, errors: [{ ...source, recovery: { action: "edit-source", operation: null } }] }), "request");
});

test("an explicit recovery decides over the legacy signals", () => {
  assert.equal(diagnosticOrigin({ ...source, recovery: { action: "edit-source", operation: null }, category: "unavailable", internal: true }), "source");
  for (const action of ["reauthenticate", "change-connection", "retry-same-key", "read-existing", "reconcile", "repair", "supply-input", "none"]) {
    assert.equal(diagnosticOrigin({ ...source, recovery: { action, operation: null } }), "request", action);
  }
  // A recovery not of its shape is no recovery: the legacy signals decide.
  assert.equal(diagnosticOrigin({ ...source, recovery: { action: "rm" } }), "source");
});

test("without a recovery: a compiler's own output and request categories aren't the program's", () => {
  assert.equal(diagnosticOrigin({ message: "x", internal: true }), "compiler-output");
  assert.equal(diagnosticOrigin({ message: "x", kind: "schema" }), "compiler-output");
  for (const category of ["authentication", "permission", "unavailable"]) assert.equal(diagnosticOrigin({ message: "x", category }), "request", category);
  assert.equal(diagnosticOrigin({ message: "x", category: "malformed" }), "source");
  assert.equal(diagnosticOrigin(source), "source");
});

test("only an answered verification whose every diagnostic is the program's is repaired", () => {
  assert.equal(repairable({ errors: [source, source] }), true);
  assert.equal(repairable({ errors: [source, { message: "x", kind: "schema" }] }), false);
  assert.equal(repairable({ errors: { message: "wrapped", details: [source] } }), true);
  assert.equal(repairable({ data: { errors: [{ message: "x", category: "authentication" }] }, errors: [] }), false);
  // verifyCode's own marks.
  assert.equal(repairable({ origin: "source", error: { message: "parse" } }), true);
  assert.equal(repairable({ origin: "request", error: { message: "offline" } }), false);
  // A failure with no diagnostic at all is a request's.
  assert.equal(repairable({ status: "error", error: { message: "down" } }), false);
});

test("a stopped repair records the api's reason and recovery, never edit-source or retry-same-key", () => {
  assert.deepEqual(repairStopFailure({ refused: true, errors: [{ message: "denied", code: "not-granted", category: "permission", reason: "not-granted", recovery: { action: "change-connection", operation: null } }] }, "request"),
    { code: "not-granted", retryable: false, message: "denied", recovery: { action: "change-connection", operation: null } });
  const lost = repairStopFailure({ responseLost: true, errors: [{ message: "socket hang up", from: -1, to: -1, recovery: { action: "edit-source", operation: null } }] }, "request");
  assert.deepEqual([lost.code, lost.retryable, lost.recovery.action], ["compile-response-lost", true, "none"]);
  // A retry-same-key is recorded as none: a generation has no same-key replay; retryable says it.
  const busy = repairStopFailure({ errors: [{ message: "busy", reason: "rate-limited", recovery: { action: "retry-same-key", operation: null } }] }, "request");
  assert.deepEqual([busy.code, busy.retryable, busy.recovery.action], ["rate-limited", true, "none"]);
  assert.equal(repairStopFailure({ errors: [{ message: "bad output", kind: "schema" }] }, "compiler-output").code, "compiler-output-invalid");
  assert.equal(repairStopFailure({ status: "error", error: { message: "down", statusCode: 503 } }, "request").retryable, true);
});

// Review of #151 (5): every branch of generateCodeForRequest that returns a
// generation's errors spreads its failure through failureOf (the atomic one
// and the composition fallback both do).
test("failureOf carries a structured failure, and nothing else", async () => {
  const { failureOf } = await import("../src/lib/code-generation/generate-for-request.js");
  const failure = { code: "token-expired", retryable: false, message: "Sign in again.", recovery: { action: "reauthenticate", operation: null } };
  assert.deepEqual(failureOf({ errors: [{ message: "x" }], failure }), { failure });
  assert.deepEqual(failureOf({ errors: [{ message: "x" }] }), {});
  assert.deepEqual(failureOf({ failure: "not one" }), {});
  assert.deepEqual(failureOf(null), {});
});
