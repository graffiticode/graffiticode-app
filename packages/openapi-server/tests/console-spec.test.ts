// Error handling follow-up: get_spec's problems come from the console error's
// typed extensions, never from its message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { routes } from "./support.ts";
import { consoleSpec } from "../src/console.ts";
import { ApiProblem } from "../src/problems.ts";

const ext = (code: string, category: string, action: string, more: Record<string, unknown> = {}) =>
  ({ code, version: 1, category, recovery: { action, operation: null }, ...more });
// One stub for the console's GraphQL endpoint, replaced by each case.
const ANY = /./;
const answer = (error: Record<string, unknown>) => {
  routes.delete(ANY);
  routes.set(ANY, () => new Response(JSON.stringify({ data: null, errors: [error] }), { status: 200, headers: { "content-type": "application/json" } }));
};
const problemOf = async () => {
  try { await consoleSpec("item-1", {}); } catch (err) { assert.ok(err instanceof ApiProblem); return err; }
  assert.fail("expected a problem");
};

test("a typed not-found is 404, whatever the message says", async () => {
  answer({ message: "something else entirely", extensions: ext("not_found", "malformed", "none") });
  const p = await problemOf();
  assert.deepEqual([p.status, p.code, p.fields.category], [404, "not_found", "malformed"]);
});

test("a typed conflict is 409 not_ready", async () => {
  answer({ message: "Item item-1 has no compiled task yet", extensions: ext("conflict", "conflict", "read-existing", { conflictReason: "not_ready" }) });
  const p = await problemOf();
  assert.deepEqual([p.status, p.code, p.fields.detail], [409, "not_ready", "The item has no content yet."]);
});

test("a spec whose program fails to compile is 409, not a retryable 503", async () => {
  answer({ message: "get_spec: the design failed to compile", extensions: ext("spec_compile_failed", "malformed", "edit-source") });
  const p = await problemOf();
  assert.deepEqual([p.status, p.code, (p.fields.recovery as any).action], [409, "spec_compile_failed", "edit-source"]);
  assert.equal(p.fields.headers, undefined);
});

test("a spec for a language without model inspection is 409 spec_unavailable, not a retryable 503", async () => {
  const message = "Spec isn't available for this language yet (L0002): model-inspection-unsupported.";
  answer({ message, extensions: ext("spec_unavailable", "unavailable", "none", { reason: "model-inspection-unsupported" }) });
  const p = await problemOf();
  assert.deepEqual([p.status, p.code, p.fields.detail, (p.fields.recovery as any).action], [409, "spec_unavailable", message, "none"]);
  assert.equal(p.fields.headers, undefined);
});

test("a refused model read keeps its status, reason and recovery, not a retryable 503", async () => {
  answer({ message: "bad token", extensions: ext("data_request_failed", "authentication", "reauthenticate", { reason: "bad-token", status: 401 }) });
  let p = await problemOf();
  assert.deepEqual([p.status, p.code, p.fields.reason, (p.fields.recovery as any).action, p.fields.headers], [401, "data_request_failed", "bad-token", "reauthenticate", undefined]);
  answer({ message: "not yours", extensions: ext("data_request_failed", "permission", "none", { status: 403 }) });
  p = await problemOf();
  assert.deepEqual([p.status, p.code, p.fields.category], [403, "data_request_failed", "permission"]);
});

test("typed unavailable and untyped errors are 503 with Retry-After; a message is never parsed", async () => {
  answer({ message: "compiled design temporarily unavailable", extensions: ext("unavailable", "unavailable", "retry-same-key") });
  let p = await problemOf();
  assert.deepEqual([p.status, p.code, p.fields.headers], [503, "unavailable", { "Retry-After": "30" }]);
  // An untyped error that happens to say "not found" is no longer read as a 404.
  answer({ message: "Item not found: item-1" });
  p = await problemOf();
  assert.deepEqual([p.status, p.code], [503, "unavailable"]);
});
