import { test } from "node:test";
import assert from "node:assert/strict";
import { markById, marks, rowSquare, unmarkSeqOf } from "./marks";

test("markById: every id, unmarked first in display order, unknown ids fall back to green", () => {
  assert.equal(marks[0].id, 6);
  assert.equal(markById(6).unmarked, true);
  assert.equal(markById(3).id, 3);
  assert.equal(markById(undefined).id, 1);
  assert.equal(markById(99).id, 1);
  assert.equal(markById("4").id, 4);
});

test("rowSquare: empty while unmarked, green once marked here, nothing for a marked item", () => {
  const rev = (i: any) => i.contentRevision ?? 0;
  const none = () => false;
  assert.equal(rowSquare({ id: "A", mark: 6, unmarkSeq: 1 }, none, rev), "unmarked");
  assert.equal(rowSquare({ id: "A", mark: 6, unmarkSeq: 1, contentRevision: 3 }, (id, r, s) => id === "A" && r === 3 && s === 1, rev), "marked-now");
  assert.equal(rowSquare({ id: "A", mark: 6, unmarkSeq: 2, contentRevision: 3 }, (id, r, s) => s === 1, rev), "unmarked", "a later unmark");
  assert.equal(rowSquare({ id: "A", mark: 1 }, () => true, rev), null);
});

test("unmarkSeqOf reads 0 for items never unmarked", () => {
  assert.equal(unmarkSeqOf({}), 0);
  assert.equal(unmarkSeqOf({ unmarkSeq: 3 }), 3);
});
