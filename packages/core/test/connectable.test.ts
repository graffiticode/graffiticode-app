// Which write outcomes left a stored result to view through the connection
// (connectable.ts): a save ("ok") and no effects ("none"); never a failure or
// a skip. Review of graffiticode-app#198.
import { test } from "node:test";
import assert from "node:assert/strict";
import { leftStoredResult, reloadsPreview, STORED_RESULT_STATUSES, viewConnectionId } from "../src/lib/connectable.js";

const write = (status: string, over: Record<string, unknown> = {}) => ({ taskId: "t1", connectionId: "conn-1", status, ...over });
const item = (status: string, over: Record<string, unknown> = {}) => ({ connectionId: "conn-1", lastWrite: write(status, over) });

test("ok and none left a stored result; failed and skipped didn't", () => {
  assert.deepEqual([...STORED_RESULT_STATUSES], ["ok", "none"]);
  for (const status of ["ok", "none"]) assert.equal(leftStoredResult(write(status)), true, status);
  for (const status of ["failed", "skipped", "", "OK"]) assert.equal(leftStoredResult(write(status)), false, status);
  assert.equal(leftStoredResult(null), false);
  assert.equal(leftStoredResult(undefined), false);
  assert.equal(leftStoredResult({}), false);
});

test("viewConnectionId views ok and none through the connection they were written through", () => {
  assert.equal(viewConnectionId(item("ok"), "t1"), "conn-1");
  assert.equal(viewConnectionId(item("none"), "t1"), "conn-1");
  for (const status of ["failed", "skipped"]) assert.equal(viewConnectionId(item(status), "t1"), null, status);
  // Another version, another connection, none current, or no version.
  assert.equal(viewConnectionId(item("none"), "t2"), null);
  assert.equal(viewConnectionId(item("none", { connectionId: "conn-2" }), "t1"), null);
  assert.equal(viewConnectionId({ ...item("none"), connectionId: null }, "t1"), null);
  assert.equal(viewConnectionId(item("none"), null), null);
  assert.equal(viewConnectionId(null, "t1"), null);
});

test("reloadsPreview: a successful write or retry (ok or none) for this version", () => {
  assert.equal(reloadsPreview(write("ok"), "t1"), true);
  assert.equal(reloadsPreview(write("none"), "t1"), true);
  assert.equal(reloadsPreview(write("failed"), "t1"), false);
  assert.equal(reloadsPreview(write("skipped"), "t1"), false);
  assert.equal(reloadsPreview(write("none"), "t2"), false);
  assert.equal(reloadsPreview(write("none"), null), false);
  assert.equal(reloadsPreview(null, "t1"), false);
});
