import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCurrentDataSection, currentDataOriginOf } from "../src/lib/code-generation-service.js";

const DATA = { ideas: ["a", "b"] };

test("without an origin the block's text is unchanged (MCP revise, corpus ping)", () => {
  const block = renderCurrentDataSection(DATA);
  assert.match(block, /^\n<CURRENT_DATA>\nWhat the current code compiles to\. This is context to read, not code to edit/);
  assert.match(block, /"ideas"/);
});

test("a model origin says it is the compiled model", () => {
  assert.match(renderCurrentDataSection(DATA, "model"), /<CURRENT_DATA>\nWhat the current code compiles to: its compiled model, the same for any input\. This is context/);
});

test("a runtime origin says it is the last run's result and may be stale", () => {
  const block = renderCurrentDataSection(DATA, "runtime");
  assert.match(block, /What the current code produced when it last ran\. Values it fetched at run time may have changed since\. This is context/);
  assert.doesNotMatch(block, /compiles to/);
});

test("null data renders nothing, whatever the origin", () => {
  assert.equal(renderCurrentDataSection(null, "model"), "");
});

test("only known origins are accepted from a request", () => {
  assert.equal(currentDataOriginOf("model"), "model");
  assert.equal(currentDataOriginOf("runtime"), "runtime");
  for (const v of ["Model", "", null, undefined, 1, {}]) assert.equal(currentDataOriginOf(v), undefined);
});
