import { test } from "node:test";
import assert from "node:assert/strict";
import { appliedOf, isNewerThanApplied, parseHelp, revisionOf } from "./open-item";

test("newer is decided by revision, then by updated", () => {
  const applied = appliedOf({ id: "A", taskId: "t", contentRevision: 4, updated: "100" });
  assert.equal(isNewerThanApplied({ id: "A", contentRevision: 5, updated: "50" }, applied), true);
  assert.equal(isNewerThanApplied({ id: "A", contentRevision: 3, updated: "500" }, applied), false, "a stale poll");
  assert.equal(isNewerThanApplied({ id: "A", contentRevision: 4, updated: "100" }, applied), false);
  assert.equal(isNewerThanApplied({ id: "A", contentRevision: 4, updated: "101" }, applied), true);
  assert.equal(isNewerThanApplied({ id: "B", contentRevision: 0 }, applied), true, "another item");
  assert.equal(isNewerThanApplied({ id: "A" }, null), true);
});

test("missing revisions read as 0, help parses defensively", () => {
  assert.equal(revisionOf({}), 0);
  assert.equal(revisionOf({ contentRevision: null }), 0);
  assert.deepEqual(parseHelp("not json"), []);
  assert.deepEqual(parseHelp('[{"user":"x"}]'), [{ user: "x" }]);
});
