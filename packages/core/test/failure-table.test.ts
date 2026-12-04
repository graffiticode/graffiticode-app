// Error handling step 4d: the app's failure table is graffiticode common's,
// vendored and pinned (src/failure-table, scripts/vendor-failure-table.mjs).
// This runs in CI with the rest of core's tests and reads only what is
// committed here: the pin's hashes, the vendored table, and the shared
// public-error fixtures, every one of which the app must reproduce.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  FAILURE_TABLE, FAILURE_TABLE_PIN, STATUS_FOR_CATEGORY, publicFieldsOf, recoveryFor, specOf, statusFor,
} from "../src/lib/failure-table.ts";
import { FAILURE_CATEGORIES, RECOVERY_ACTIONS, isReason } from "../src/lib/public-error.ts";
import { GENERATION_CODES_WITHOUT_REASON, GENERATION_REASON_ALIASES, generationReasonOf } from "../src/lib/generation-reasons.ts";
import { generationFailureOf } from "../src/generation-jobs.ts";
import { legacyWriteProblem } from "../src/lib/write-errors.ts";

const vendored = (name: string) => readFileSync(new URL(`../src/failure-table/${name}`, import.meta.url));
const FIXTURES = JSON.parse(vendored("public-errors.json").toString("utf8"));

test("the vendored files are the pinned ones", () => {
  assert.equal(FAILURE_TABLE_PIN.repository, "graffiticode/graffiticode");
  assert.match(FAILURE_TABLE_PIN.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(FAILURE_TABLE_PIN.files).sort(), ["failures.json", "public-errors.json"]);
  for (const [name, { sha256 }] of Object.entries(FAILURE_TABLE_PIN.files)) {
    assert.equal(createHash("sha256").update(vendored(name)).digest("hex"), sha256, `${name} doesn't match its pin`);
  }
});

test("the app's categories and recovery actions are the table's", () => {
  assert.deepEqual([...FAILURE_CATEGORIES], FAILURE_TABLE.categories);
  assert.deepEqual([...RECOVERY_ACTIONS], FAILURE_TABLE.recoveryActions);
  assert.equal(FIXTURES.version, FAILURE_TABLE.version);
});

test("every registered reason is a reason the app accepts", () => {
  for (const reason of Object.keys(FAILURE_TABLE.specs)) assert.ok(isReason(reason), reason);
});

test("the app reproduces every shared fixture's reason, category and recovery", () => {
  assert.ok(FIXTURES.cases.length >= 37);
  for (const { name, error, options, expected } of FIXTURES.cases) {
    const { requestRef: _ref, ...decided } = options ?? {};
    assert.deepEqual(publicFieldsOf(error, decided), {
      reason: expected.reason, category: expected.category, recovery: expected.recovery, retryable: expected.retryable,
    }, name);
  }
});

test("a failed record is never told to retry with the same key; other guidance stands", () => {
  assert.equal(recoveryFor("compile-not-sent", { operation: "write", recordedState: "failed" }).action, "none");
  assert.equal(recoveryFor("compile-not-sent", { operation: "write", recordedState: "pending" }).action, "read-existing");
  assert.equal(recoveryFor("compile-not-sent", { operation: "write" }).action, "retry-same-key");
  assert.equal(recoveryFor("not-granted", { operation: "write", recordedState: "failed" }).action, "change-connection");
  assert.equal(recoveryFor("item-authority-unavailable", { temporary: true, recordedState: "failed" }).action, "none");
});

test("statuses: each reason's own, else its category's", () => {
  for (const [reason, spec] of Object.entries(FAILURE_TABLE.specs)) {
    assert.equal(statusFor(reason, spec.category), spec.status, reason);
  }
  // Every category's default status is the one its registered reasons have,
  // apart from the reasons that name their own.
  for (const category of FAILURE_TABLE.categories) {
    const statuses = Object.values(FAILURE_TABLE.specs).filter(s => s.category === category).map(s => s.status);
    const usual = statuses.sort((a, b) => statuses.filter(x => x === b).length - statuses.filter(x => x === a).length)[0];
    assert.equal(STATUS_FOR_CATEGORY[category], usual, category);
  }
  assert.equal(statusFor("rate-limited", "unavailable"), 429);
  assert.equal(statusFor(null, "unavailable"), 503);
  assert.equal(statusFor("some-unknown-reason", "conflict"), 409);
});

test("statuses across categories: an explicit category wins, as in common (#523)", () => {
  // A reason's own status only while the kept category is still its own.
  assert.equal(statusFor("rate-limited", "permission"), 403);
  assert.equal(statusFor("command-not-found", "permission"), 404);
  assert.equal(statusFor("command-not-found", "malformed"), 400);
  assert.equal(statusFor("rate-limited", "conflict"), 409);
  // No (or an invalid) category: the reason's own.
  assert.equal(statusFor("rate-limited"), 429);
  assert.equal(statusFor("command-not-found"), 404);
  assert.equal(statusFor("rate-limited", "not-a-category"), 429);
  assert.equal(statusFor("some-unknown-reason"), 503);
});

test("generation codes: explicit aliases to registered reasons; codes without one carry none", () => {
  for (const [code, reason] of Object.entries(GENERATION_REASON_ALIASES)) {
    assert.ok(specOf(reason), `${code} → ${reason} isn't registered`);
    assert.equal(generationReasonOf(code), reason);
  }
  // When common registers a reason for one of these, it gets an alias here.
  for (const code of GENERATION_CODES_WITHOUT_REASON) {
    assert.equal(specOf(code), undefined, `${code} is registered now: alias it`);
    assert.equal(generationReasonOf(code), null, code);
  }
  // A code that is itself a registered reason is its own reason.
  assert.equal(generationReasonOf("compile-response-lost"), "compile-response-lost");
  assert.equal(generationReasonOf("not-granted"), "not-granted");
  // C4's respondent reasons left common with its retirement (graffiticode
  // fdd9b9a4): a respondent refusal's code now carries no canonical reason.
  assert.equal(generationReasonOf("respondent-credential-missing"), null);
  assert.equal(generationReasonOf("not-a-reason"), null);
  // graffiticode#526 registered the four codes that had none.
  assert.deepEqual(
    ["credentials_refused", "generation_failed", "compiler-output-invalid", "verification-failed", "out_of_scope"].map(generationReasonOf),
    ["credentials-refused", "generation-failed", "compiler-output-invalid", "verification-failed", "out-of-scope"]);
  assert.deepEqual(GENERATION_CODES_WITHOUT_REASON, []);
});

test("a generation failure keeps its public code, message and retryable, and carries its reason beside them", () => {
  const failure = generationFailureOf({ code: "deadline_exceeded", retryable: true, message: "Generation did not finish in time. Try again." });
  assert.deepEqual(failure, {
    code: "deadline_exceeded", retryable: true, message: "Generation did not finish in time. Try again.",
    recovery: { action: "none", operation: null }, reason: "deadline-exceeded",
  });
  // Terminal: never an automatic retry, whatever the reason's own rule.
  const lost = generationFailureOf({ code: "compile-response-lost", retryable: true, message: "lost", recovery: { action: "retry-same-key", operation: "read" } });
  assert.equal(lost.recovery.action, "none");
  assert.equal(lost.reason, "compile-response-lost");
  // Public code, message and retryable unchanged; terminal: recovery none.
  for (const [code, retryable, reason] of [["credentials_refused", true, "credentials-refused"], ["generation_failed", false, "generation-failed"], ["compiler-output-invalid", true, "compiler-output-invalid"], ["verification-failed", false, "verification-failed"]] as const) {
    assert.deepEqual(generationFailureOf({ code, retryable, message: "m" }), { code, retryable, message: "m", recovery: { action: "none", operation: null }, reason });
  }
  assert.equal("reason" in generationFailureOf({ code: "an_app_code_with_no_reason", retryable: false, message: "x" }), false);
});

test("an older write record's Retry follows the shared table, not a flag of its own", () => {
  const retry = (message: string) => legacyWriteProblem(message, "Graffiticode").retryable;
  assert.equal(retry("permission denied (policy-unavailable)"), true);
  assert.equal(retry("permission denied (preflight-unavailable)"), true);
  // Changed in 4d (each was retryable before): the shared table gives none.
  assert.equal(retry("permission denied (token-expiring)"), false);
  assert.equal(retry("permission denied (language-override-refused)"), false);
  // Owner decision (review of #170): with no Retry, the guidance names a new save.
  assert.match(legacyWriteProblem("permission denied (language-override-refused)", "Graffiticode").text,
    /Remove the override, then recompile to start a new save\.$/);
  assert.equal(retry("permission denied (revision-not-approved)"), false);
  // A message naming no known code: no evidence a resend is safe.
  assert.equal(retry("something unexpected"), false);
});
