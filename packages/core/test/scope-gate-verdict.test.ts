import { test } from "node:test";
import assert from "node:assert/strict";
import { readClassifierVerdict } from "../src/lib/language-router.js";

const candidates = ["0180", "0184", "0185"];

test("an in-scope flag is in scope", () => {
  assert.deepEqual(readClassifierVerdict({ inScope: true }, "0179", candidates), { inScope: true, routedLang: null, reason: "" });
});

test("routing to the language being judged is in scope, not a refusal", () => {
  for (const routedLang of ["0179", "L0179", "l0179", " L0179 "]) {
    const r = readClassifierVerdict(
      { inScope: false, routedLang, reason: "a non-interactive reference document that L0179 handles" },
      "0179",
      candidates,
    );
    assert.deepEqual(r, { inScope: true, routedLang: null, reason: "" }, routedLang);
  }
});

test("routing to another catalog language reroutes", () => {
  assert.deepEqual(
    readClassifierVerdict({ inScope: false, routedLang: "L0184", reason: "a chart" }, "0179", candidates),
    { inScope: false, routedLang: "0184", reason: "a chart" },
  );
});

test("no language, or one outside the catalog, refuses", () => {
  for (const routedLang of [null, undefined, "", "0171", "9999"]) {
    const r = readClassifierVerdict({ inScope: false, routedLang, reason: "nothing fits" }, "0179", candidates);
    assert.deepEqual(r, { inScope: false, routedLang: null, reason: "nothing fits" }, String(routedLang));
  }
});
