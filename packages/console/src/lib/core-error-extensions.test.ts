// Error handling 3a: core's errors carry `extensions` (their code and the
// public fields), and graphql-js copies an error's own extensions into the
// GraphQL error it reports, as the console's server does for a resolver that
// throws one. The console's resolvers mostly pre-check and throw plain errors;
// core errors reach callers mainly through the MCP and REST adapters (3c).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GraphQLError } from "graphql";
import { ConflictError, ForbiddenError, NotFoundError } from "@graffiticode-app/core/errors";
import { FreePlanError } from "@graffiticode-app/core/lib/free-plan-context";

const reported = (err: Error) => new GraphQLError(err.message, { originalError: err }).toJSON();

test("each core error reports its code and the public fields, its message unchanged", () => {
  const forbidden = reported(new ForbiddenError("Connections require a full account."));
  assert.equal(forbidden.message, "Connections require a full account.");
  assert.deepEqual(forbidden.extensions, { code: "forbidden", version: 1, category: "permission", recovery: { action: "none", operation: null } });
  assert.deepEqual(reported(new NotFoundError("Item not found: x")).extensions, { code: "not_found", version: 1, category: "malformed", recovery: { action: "none", operation: null } });
  // A conflict passes: read the item again. Its own reason stays, as conflictReason.
  assert.deepEqual(reported(new ConflictError("generation_in_progress", "busy")).extensions, {
    code: "conflict", version: 1, category: "conflict", recovery: { action: "read-existing", operation: null }, conflictReason: "generation_in_progress",
  });
  // The error objects keep what they had: code, reason, message.
  const conflict = new ConflictError("item_changed", "changed");
  assert.deepEqual([conflict.code, conflict.reason, conflict.message], ["conflict", "item_changed", "changed"]);
});

test("a free-plan error keeps every existing extension, with the public fields beside them", () => {
  const err = new FreePlanError("free_plan_session_invalid", 401, { error: "free_plan_session_invalid", message: "Sign in again." });
  const ext = reported(err).extensions;
  assert.deepEqual(ext, {
    version: 1, category: "authentication", recovery: { action: "none", operation: null },
    code: "free_plan_session_invalid", status: 401, error: "free_plan_session_invalid", message: "Sign in again.",
  });
  // A payload field of the same name wins over the added one.
  assert.equal(new FreePlanError("x", 403, { category: "kept" }).extensions.category, "kept");
});
