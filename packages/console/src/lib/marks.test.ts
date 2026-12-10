import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnmarked, markById, marks } from "./marks";

test("markById: every id, unmarked first in display order, unknown ids fall back to green", () => {
  assert.equal(marks[0].id, 6);
  assert.equal(markById(6).unmarked, true);
  assert.equal(markById(3).id, 3);
  assert.equal(markById(undefined).id, 1);
  assert.equal(markById(99).id, 1);
  assert.equal(markById("4").id, 4);
});

test("isUnmarked: mark 6 only", () => {
  assert.equal(isUnmarked({ mark: 6 }), true);
  assert.equal(isUnmarked({ mark: 1 }), false);
  assert.equal(isUnmarked({}), false);
});
