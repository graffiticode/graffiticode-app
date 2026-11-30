// Error handling 3a: what the app accepts of the api's public error fields.
// Anything not of its shape is dropped, never stored or shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { categoryForStatus, errorExtensions, firstPublicFailure, isReason, publicFailureOf, recoveryOf, RECOVERY_ACTIONS } from "../src/lib/public-error.js";

test("mirrors common's recovery actions", () => {
  assert.deepEqual([...RECOVERY_ACTIONS], ["retry-same-key", "read-existing", "reauthenticate", "change-connection", "edit-source", "supply-input", "reconcile", "repair", "none"]);
});

test("accepts a reason only of its shape and length", () => {
  for (const ok of ["not-granted", "authorization-denied:not-granted", "a".repeat(128)]) assert.equal(isReason(ok), true, ok);
  for (const bad of ["a".repeat(129), "Has Spaces", "x_y", "", "-a", 7, null, undefined]) assert.equal(isReason(bad), false, String(bad));
});

test("accepts a recovery only with a known action and a short or null operation", () => {
  assert.deepEqual(recoveryOf({ action: "reconcile", operation: "write" }), { action: "reconcile", operation: "write" });
  assert.deepEqual(recoveryOf({ action: "none" }), { action: "none", operation: null });
  for (const bad of [null, "none", [], { action: "rm -rf" }, { action: "none", operation: 7 }, { action: "none", operation: "x".repeat(33) }]) {
    assert.equal(recoveryOf(bad), null, JSON.stringify(bad));
  }
});

test("reads a failure's checked fields from a body, a command or a diagnostic", () => {
  assert.deepEqual(publicFailureOf({ reason: "not-granted", recovery: { action: "change-connection", operation: null }, message: "SENTINEL" }),
    { reason: "not-granted", recovery: { action: "change-connection", operation: null } });
  assert.deepEqual(publicFailureOf({ reason: "Bad Reason", recovery: { action: "?" } }), {});
  assert.deepEqual(firstPublicFailure([null, { message: "no fields" }, { reason: "stage-failed" }, { reason: "later" }]), { reason: "stage-failed" });
  assert.deepEqual(firstPublicFailure([]), {});
});

test("builds a core error's extensions beside its code", () => {
  assert.deepEqual(errorExtensions({ code: "forbidden", category: "permission" }), { code: "forbidden", version: 1, category: "permission", recovery: { action: "none", operation: null } });
  assert.deepEqual(errorExtensions({ code: "x", reason: "not-granted", category: "permission" }).reason, "not-granted");
  assert.equal("reason" in errorExtensions({ code: "x", reason: "Not One", category: "permission" }), false);
  assert.deepEqual([401, 403, 404, 409, 429, 500].map(categoryForStatus), ["authentication", "permission", "malformed", "conflict", "unavailable", "unavailable"]);
});
