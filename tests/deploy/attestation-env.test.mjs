// GC_API_ATTESTATION is owned by deploy.json, never inherited. The deploy CLI
// releases with --update-env-vars, which keeps every variable it isn't given,
// so a stage-only value (the #213 I4 candidate, 2026-12-18) stayed on the
// console's template and reached production on 2026-12-29. Core enables
// attestation only for the exact value "on" (packages/core/src/config.ts).
// - console and app state it explicitly, "off" or "on", on every release;
// - mcp and openapi never carry it: removeEnv drops it, and forbiddenEnv
//   refuses to promote a candidate that has it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const deploy = JSON.parse(readFileSync(new URL("../../deploy.json", import.meta.url), "utf8"));
const services = deploy.services ?? deploy;
const NAMES = ["GC_API_ATTESTATION", "GC_CANDIDATE_TAG_DOMAIN"];

test("console and app set GC_API_ATTESTATION explicitly", () => {
  for (const name of ["console", "app"]) {
    const value = services[name].env?.GC_API_ATTESTATION;
    assert.ok(value === "off" || value === "on", `${name}: GC_API_ATTESTATION must be "off" or "on", not ${JSON.stringify(value)}`);
  }
});

test("the F1 flip is not on main: console and app stay off until its reviewed rollout", () => {
  for (const name of ["console", "app"]) assert.equal(services[name].env.GC_API_ATTESTATION, "off", name);
});

test("mcp and openapi remove and forbid the attestation variables", () => {
  for (const name of ["mcp", "openapi"]) {
    const s = services[name];
    for (const v of NAMES) {
      assert.ok(s.removeEnv?.includes(v), `${name}: removeEnv must list ${v}`);
      assert.ok(s.forbiddenEnv?.includes(v), `${name}: forbiddenEnv must list ${v}`);
      assert.equal(s.env?.[v], undefined, `${name}: ${v} must not be set`);
    }
  }
});
