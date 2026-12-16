// Free plan (read-only accounts): REST reports plan_free as 403 with its
// billing link, and access_unverified as a retryable 503.
import assert from "node:assert/strict";
import test from "node:test";
import { ReadOnlyAccountError } from "@graffiticode-app/core/errors";
import { AccessUnverifiedError } from "@graffiticode-app/core/lib/account-access";
import { fromCoreError } from "../src/errors.js";

for (const op of ["create", "edit", "generate"] as const) {
  test(`plan_free on ${op} is a 403 problem with the billing link`, () => {
    const p = fromCoreError(new ReadOnlyAccountError(op, "legacy_free"));
    assert.equal(p.status, 403);
    assert.equal(p.code, "plan_free");
    assert.equal((p.fields as any).billing_url, "https://console.graffiticode.org/billing");
    assert.equal((p.fields as any).reason, "legacy-free");
  });
}

test("plan_free wrapped by a create still maps (cause)", () => {
  const wrapped = new Error("Failed to create item: x");
  (wrapped as any).cause = new ReadOnlyAccountError("create", "no_subscription");
  assert.equal(fromCoreError(wrapped).code, "plan_free");
});

test("access_unverified is a retryable 503", () => {
  const p = fromCoreError(new AccessUnverifiedError());
  assert.equal(p.status, 503);
  assert.equal((p.fields as any).headers["Retry-After"], "5");
});
