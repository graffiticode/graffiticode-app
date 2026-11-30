// Error handling 3c: what a structured tool error keeps, and the tool result it
// becomes (server.ts). Only checked fields from an error's extensions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { publicErrorOf, structuredErrorLine, structuredErrorResult, StructuredToolError } from "../src/structured-error.js";
import { asGraphqlError } from "../src/core-backend.js";
import { ConflictError, ForbiddenError } from "@graffiticode-app/core/errors";

const CONFLICT = { code: "conflict", version: 1, category: "conflict", recovery: { action: "read-existing", operation: null }, conflictReason: "generation_in_progress" };

test("keeps only an error's checked public fields", () => {
  assert.deepEqual(publicErrorOf({ ...CONFLICT, secret: "SENTINEL", stack: "x" }), CONFLICT);
  assert.deepEqual(publicErrorOf({ code: "forbidden", version: 1, category: "permission", recovery: { action: "none", operation: null }, reason: "not-granted" }),
    { version: 1, code: "forbidden", reason: "not-granted", category: "permission", recovery: { action: "none", operation: null } });
  // Not a structured error: no version, a category or recovery not of its shape.
  for (const bad of [null, "x", {}, { code: "conflict" }, { ...CONFLICT, version: 2 }, { ...CONFLICT, category: "other" }, { ...CONFLICT, recovery: { action: "rm" } }]) {
    assert.equal(publicErrorOf(bad), null, JSON.stringify(bad));
  }
  // An odd code or conflict reason is left out, never echoed.
  assert.equal("code" in publicErrorOf({ ...CONFLICT, code: "Has Spaces <x>" })!, false);
});

test("the tool result keeps the existing text first, then the reason and next action, and the fields in _meta", () => {
  const error = new StructuredToolError("GraphQL error: This item is still generating.", publicErrorOf(CONFLICT)!);
  const result = structuredErrorResult(error, error.message);
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text,
    "Error: GraphQL error: This item is still generating.\n\nReason: generation_in_progress (conflict). Next: read the item again (get_item) before deciding anything.");
  assert.deepEqual(result._meta, { "graffiticode/error": CONFLICT });
  assert.match(structuredErrorLine({ version: 1, category: "permission", recovery: { action: "none", operation: null } }), /^Reason: permission \(permission\)\. Next: don't retry automatically/);
});

test("the core backend keeps a core error's extensions, its message unchanged", () => {
  const conflict = asGraphqlError(new ConflictError("generation_in_progress", "This item is still generating."));
  assert.ok(conflict instanceof StructuredToolError);
  assert.equal(conflict.message, "GraphQL error: This item is still generating.");
  assert.deepEqual((conflict as StructuredToolError).publicError, CONFLICT);
  // A wrapped create refusal keeps its cause's.
  const wrapped = Object.assign(new Error("Failed to create item: Forbidden"), { cause: new ForbiddenError("Forbidden") });
  assert.equal((asGraphqlError(wrapped) as StructuredToolError).publicError.code, "forbidden");
  // A plain error stays a plain one.
  const plain = asGraphqlError(new Error("boom"));
  assert.equal(plain instanceof StructuredToolError, false);
  assert.equal(plain.message, "GraphQL error: boom");
});
