import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { configFromPublic, setCoreConfig } from "../src/config.js";
import { hasInternalToken, isExcludedSession, isInternalRequest } from "../src/lib/funnel-exclusions.js";

const withToken = (internalToken: string) => {
  const base = configFromPublic({ hosts: { api: "", auth: "", console: "" }, auth: { firebase: { apiKey: "" } } } as any);
  setCoreConfig({ ...base, funnel: { ...base.funnel, internalToken } });
};
afterEach(() => setCoreConfig(null));

test("the internal header must match the secret, never merely be present", () => {
  withToken("s3cret");
  assert.equal(hasInternalToken("s3cret"), true);
  assert.equal(hasInternalToken(["s3cret"]), true);
  for (const v of ["true", "1", "", undefined]) assert.equal(hasInternalToken(v), false);
  assert.equal(isInternalRequest({ internalHeader: "s3cret" }), true);
  assert.equal(isInternalRequest({ internalHeader: "true" }), false);
});

test("with no secret configured, no header matches", () => {
  withToken("");
  for (const v of ["", "anything", undefined]) assert.equal(hasInternalToken(v), false);
});

test("the release-test account is excluded", () => {
  withToken("");
  assert.equal(isExcludedSession("5b59e375c119fce70c744fcfa534596c5a3900bbcadaf70121325fb547dc8d04"), true);
  assert.equal(isExcludedSession("0".repeat(64)), false);
});
