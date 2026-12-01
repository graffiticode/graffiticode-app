// node:test via tsx: `npm test`. The fresh copy's source text (respondent-copy.ts); the whole
// reconstruction runs against the emulator in tests/baseline/respondent-copy.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { freshCopySource } from "../src/respondent-copy.js";
import { findLanguageById } from "../src/lib/languages.js";

test("a fresh copy is the survey's id exactly as written, with the item's own session and nothing else", () => {
  assert.equal(freshCopySource("civic-priorities"), 'survey [id "civic-priorities" session-id get-val-public "itemId"]..');
  assert.equal(freshCopySource("civic-priorities-7"), 'survey [id "civic-priorities-7" session-id get-val-public "itemId"]..');
});

test("only L0182 declares the single-survey fresh copy", () => {
  assert.deepEqual(findLanguageById("0182")?.respondent, { binding: "itemId", freshCopy: "single-survey" });
  assert.equal(findLanguageById("0180")?.respondent, undefined);
});
