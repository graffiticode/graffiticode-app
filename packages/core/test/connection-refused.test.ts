// Review of app#161: a Policy failure's recovery, when Policy sent none,
// follows from what may have happened and whether the request writes. A
// category or status alone never grants a write a retry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConnectionRefusedError } from "../src/errors.js";

const recovery = (refusal: ConstructorParameters<typeof ConnectionRefusedError>[1], kind: "read" | "write") =>
  (new ConnectionRefusedError("m", refusal, kind).extensions.recovery as { action: string }).action;

test("an unknown outcome: a read may be retried, a write is checked first", () => {
  for (const status of [200, 500, 502, 503, 504]) {
    assert.equal(recovery({ status, outcome: "unknown" }, "read"), "retry-same-key", `read ${status}`);
    assert.equal(recovery({ status, outcome: "unknown" }, "write"), "read-existing", `write ${status}`);
  }
  // No outcome said: unknown.
  assert.equal(recovery({ status: 503 }, "write"), "read-existing");
});

test("never sent: anything may be sent again", () => {
  assert.equal(recovery({ status: 503, outcome: "not-sent" }, "write"), "retry-same-key");
  assert.equal(recovery({ status: 503, outcome: "not-sent" }, "read"), "retry-same-key");
});

test("refused: nothing was done", () => {
  for (const kind of ["read", "write"] as const) {
    assert.equal(recovery({ status: 401, outcome: "refused" }, kind), "reauthenticate");
    assert.equal(recovery({ status: 429, outcome: "refused" }, kind), "retry-same-key");
    assert.equal(recovery({ status: 403, outcome: "refused" }, kind), "none");
    assert.equal(recovery({ status: 404, outcome: "refused" }, kind), "none");
  }
});

test("Policy's own valid recovery decides; an invalid one is ignored", () => {
  assert.equal(recovery({ status: 503, outcome: "unknown", recovery: { action: "retry-same-key", operation: null } }, "write"), "retry-same-key");
  assert.equal(recovery({ status: 503, outcome: "unknown", recovery: { action: "explode" } }, "write"), "read-existing");
});
