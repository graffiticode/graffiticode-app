// Free plan (read-only accounts): a plan_free refusal reaches the agent as
// Graffiticode's own, with its billing link, on both backends (console
// GraphQL extensions, and core in process); access_unverified says try later.
import assert from "node:assert/strict";
import test from "node:test";
import { ReadOnlyAccountError } from "@graffiticode-app/core/errors";
import { AccessUnverifiedError } from "@graffiticode-app/core/lib/account-access";
import { asGraphqlError } from "../src/core-backend.js";
import { FreePlanLimitError, buildFreePlanLimitText, parseFreePlanError } from "../src/free-plan-limit.js";

for (const op of ["create", "edit", "generate"] as const) {
  test(`plan_free on ${op} keeps its code and billing link (core in process)`, () => {
    const mapped = asGraphqlError(new ReadOnlyAccountError(op, "no_subscription"));
    assert.ok(mapped instanceof FreePlanLimitError);
    assert.equal((mapped as FreePlanLimitError).code, "plan_free");
    const text = buildFreePlanLimitText(mapped as FreePlanLimitError);
    assert.match(text, /Free plan\*\* \(plan_free\)/);
    assert.match(text, /console\.graffiticode\.org\/billing/);
    assert.match(text, /Do not retry/);
  });

  test(`plan_free on ${op} keeps its code through GraphQL extensions`, () => {
    const err = new ReadOnlyAccountError(op, "canceled");
    const parsed = parseFreePlanError(err.extensions, err.message);
    assert.ok(parsed);
    assert.equal(parsed!.code, "plan_free");
    assert.equal(parsed!.signupUrl, "https://console.graffiticode.org/billing");
  });
}

test("access_unverified says to try again later, not that the account is Free", () => {
  const mapped = asGraphqlError(new AccessUnverifiedError());
  assert.ok(mapped instanceof FreePlanLimitError);
  const text = buildFreePlanLimitText(mapped as FreePlanLimitError);
  assert.match(text, /couldn't check this account's plan/);
  assert.doesNotMatch(text, /Free plan/);
});
