// node:test via tsx: `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { describeWriteProblem, canRetryWrite, isCheckableWrite, itemWriteFields, reconcileTarget, describeReconcile, describeReconcileRefusal, legacyWriteProblem } from "@graffiticode-app/core/lib/write-errors";

const failed = (message: string) => describeWriteProblem({ status: "failed", message }, "Graffiticode");

// The api's W4 refusal messages, as the console records them (message, then
// the reason code when the message doesn't already name it).
const W4 = {
  "invocation-incompatible": "Error: this run started under an earlier permission contract and can't be resumed. Start a new run (a new idempotency key); it may repeat writes this run already made (invocation-incompatible)",
  "pinned-revision-unavailable": "Error: the compiler revision this run was admitted on is no longer available (s0); start a new run, which may repeat its writes (pinned-revision-unavailable)",
  "plan-mismatch": "Error: permission denied (plan-mismatch)",
  "stage-not-pinnable": "Error: permission denied (stage-not-pinnable)",
  "language-override-refused": "Error: a language override (L0176) can't run through a connection; remove it to run this (language-override-refused)",
  "revision-not-approved": "Error: permission denied (revision-not-approved)",
  "preflight-unavailable": "Error: preflight of s0 failed (503) (preflight-unavailable)",
  "token-expiring": "Error: /v1/execute failed (409) (token-expiring)",
};

test("a pre-cutover run explains itself and points to Recompile, not Retry (it would loop)", () => {
  const p = failed(W4["invocation-incompatible"]);
  assert.equal(p?.retryable, false);
  assert.match(p!.text, /security update/);
  assert.match(p!.text, /Recompile/);
  // Retry is offered only if the current connection has changed.
  assert.equal(canRetryWrite(p, { connectionId: "c1" }, "c1"), false);
  assert.equal(canRetryWrite(p, { connectionId: "c1" }, "c2"), true);
});

test("every W4 refusal gets a plain explanation and the right retry decision", () => {
  // Step 4d: an older record's Retry is the shared table's recovery for the
  // code its message names. language-override-refused, revision-not-approved
  // and token-expiring were retryable by the app's own flags; the shared
  // table gives each `none` (a resend of the same key can't change them).
  const retryable: Record<string, boolean> = {
    "invocation-incompatible": false, "pinned-revision-unavailable": false, "plan-mismatch": false,
    "stage-not-pinnable": false, "language-override-refused": false,
    "revision-not-approved": false, "preflight-unavailable": true, "token-expiring": false,
  };
  for (const [code, message] of Object.entries(W4)) {
    const p = failed(message);
    assert.ok(p, code);
    assert.equal(p!.retryable, retryable[code], code);
    assert.doesNotMatch(p!.text, /idempotency key|Error:/, `${code}: shows the raw message`);
  }
});

test("an uncertain outcome still says so, and earlier mappings are unchanged", () => {
  const lost = failed("Error: stage s0's compiler didn't answer, so what it did through the connection is uncertain. Check before running it again: a retry with the same key replays only what was recorded (compile-response-lost)");
  assert.equal(lost?.retryable, false);
  assert.match(lost!.text, /uncertain/);
  assert.equal(failed("Error: permission denied (not-granted)")?.retryable, false);
  // Step 4d: a message naming no known code offers no Retry (the shared
  // table's rule for an unknown reason); it was retryable before.
  assert.equal(failed("something unexpected")?.retryable, false);
  assert.equal(describeWriteProblem({ status: "ok", message: null }, "Graffiticode"), null);
});

// Reconciliation (capability W5, WRITE-02).
test("a partial save is explained, and Retry isn't offered: it would only replay the partial outcome", () => {
  const p = failed("Error: Item bank save partial: items write failed (authorization-denied:not-granted)");
  assert.equal(p?.retryable, false);
  assert.match(p!.text, /Only part of this save/);
});

test("only an uncertain or partial save can be checked", () => {
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: Item bank save uncertain: socket hang up" }), true);
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: Item bank save partial: items" }), true);
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: permission denied (not-granted)" }), false);
  assert.equal(isCheckableWrite({ status: "ok" }), false);
  assert.equal(isCheckableWrite(null), false);
});

test("a check targets the exact attempt: after a fresh rerun, reloaded, it's the rerun's key, never a derived one", () => {
  const uncertain = "Error: Item bank save uncertain: socket hang up";
  // The first save, then a deliberate rerun with a fresh key; each replaces lastWrite.
  const first = { taskId: "t1", connectionId: "conn-1", status: "failed", message: uncertain, idempotencyKey: "save:item-1:t1:conn-1" };
  const rerun = { ...first, idempotencyKey: "recompile:3f2a…", at: 2 };
  // As stored and read back after a reload.
  const reloaded = JSON.parse(JSON.stringify(rerun));
  assert.deepEqual(reconcileTarget(reloaded), { connectionId: "conn-1", idempotencyKey: "recompile:3f2a…" });
  assert.notDeepEqual(reconcileTarget(reloaded), reconcileTarget(first));
  // A save from before keys were stored can't be checked.
  const { idempotencyKey: _k, ...legacy } = first;
  assert.equal(reconcileTarget(legacy), null);
  assert.equal(reconcileTarget({ ...rerun, connectionId: null }), null);
});

test("a check's verdict reads plainly: confirmed only when every record carries the save's mark", () => {
  const applied = describeReconcile({ operations: [{ verdict: "applied", final: true, records: [{ landed: true }, { landed: true }] }] });
  assert.equal(applied.verdict, "applied");
  assert.match(applied.text, /^Confirmed/);

  const unresolved = describeReconcile({ operations: [{ verdict: "unresolved", final: false, records: [{ landed: true, found: true, matches: true }, { landed: false, found: true, matches: false }] }] });
  assert.equal(unresolved.verdict, "unresolved");
  assert.match(unresolved.text, /1 of 2 records .* carry its mark, and the item bank now holds different content/);
  assert.match(unresolved.text, /may repeat/);

  const early = describeReconcile({ operations: [{ verdict: "too-early", retryAfter: "2026-10-14T18:00:00.000Z" }] });
  assert.deepEqual([early.verdict, early.retryAfter], ["too-early", "2026-10-14T18:00:00.000Z"]);

  assert.match(describeReconcile({ operations: [{ verdict: "unresolved", reason: "no-evidence" }] }).text, /before saves could be checked/);
  assert.match(describeReconcile({ operations: [{ verdict: "unresolved", reason: "read-failed" }] }).text, /couldn't be read/);
  // An applied verdict that isn't final, or none at all, never confirms.
  assert.equal(describeReconcile({ operations: [{ verdict: "applied", final: false }] }).verdict, "unresolved");
  assert.equal(describeReconcile({ operations: [] }).verdict, "unresolved");
});

test("a save is checkable only when it is uncertain or partial and its key was recorded", () => {
  const uncertain = { status: "failed", message: "Error: Item bank save uncertain: socket hang up", connectionId: "conn-1" };
  // The server's `checkable` field is exactly this: a save made before keys were recorded isn't.
  assert.equal(Boolean(reconcileTarget(uncertain)), false);
  assert.equal(Boolean(reconcileTarget({ ...uncertain, idempotencyKey: "save:k" })), true);
  assert.equal(Boolean(reconcileTarget({ ...uncertain, message: "Error: permission denied (not-granted)", idempotencyKey: "save:k" })), false);
});

test("a refused check says why in plain language, never as a bare code", () => {
  assert.match(describeReconcileRefusal("receipt-not-found"), /isn't in the records/);
  assert.match(describeReconcileRefusal("invocation-not-found"), /isn't in the records/);
  assert.match(describeReconcileRefusal("not-granted"), /no longer covers saving/);
  assert.match(describeReconcileRefusal("no-credential"), /no longer available/);
  assert.match(describeReconcileRefusal("credential-binding-mismatch"), /credentials have changed/);
  assert.match(describeReconcileRefusal(undefined), /Try again in a moment/);
  // Anything unforeseen still names its code, so it can be looked up.
  assert.match(describeReconcileRefusal("something-new"), /something-new/);
});

test("an item's lastWrite reaches GraphQL with what the check needs: its key, confirmed and the latest check", () => {
  // As stored on the item doc: numeric times, the key the attempt used.
  const stored = {
    taskId: "t1", connectionId: "conn-1", status: "failed", message: "Error: Item bank save uncertain: socket hang up",
    at: 1760000000000, idempotencyKey: "save:item-1:t1:conn-1",
    reconcile: { verdict: "unresolved", text: "Not confirmed yet.", at: 1760000060000 },
  };
  const parent = itemWriteFields(stored);
  // ItemWrite.checkable is Boolean(reconcileTarget(parent)): the projection must keep the key.
  assert.deepEqual(reconcileTarget(parent), { connectionId: "conn-1", idempotencyKey: "save:item-1:t1:conn-1" });
  assert.deepEqual(parent?.reconcile, { verdict: "unresolved", text: "Not confirmed yet.", at: "1760000060000" });
  assert.equal(parent?.at, "1760000000000");
  assert.equal(parent?.confirmed, null);

  // After a check confirmed it: a success, confirmed, no longer checkable.
  const { message: _m, ...rest } = stored;
  const confirmed = itemWriteFields({ ...rest, status: "ok", confirmed: true, reconcile: { verdict: "applied", text: "Confirmed.", at: 1760000120000 } });
  assert.equal(confirmed?.confirmed, true);
  assert.equal(confirmed?.reconcile?.verdict, "applied");
  assert.equal(reconcileTarget(confirmed), null);

  // No write recorded yet; a save from before keys were stored can't be checked.
  assert.equal(itemWriteFields(undefined), null);
  const { idempotencyKey: _k, ...legacy } = stored;
  assert.equal(reconcileTarget(itemWriteFields(legacy)), null);
});

// C5d (graffiticode docs/c5d-refusal-and-hold-plan.md decision 5): Broker
// answers a definitively refused capture `refused`, final. At release 18e9b7ba
// the formatter read that as unresolved, "0 of 0 records … To save again,
// recompile."
test("a refused capture reads as refused, never as an unconfirmed save", () => {
  const refused = describeReconcile({ operations: [{ verdict: "refused", final: true }] });
  assert.deepEqual(refused, { verdict: "refused", text: "This capture wasn't published because its image was unavailable. Try capturing again." });
  assert.doesNotMatch(refused.text, /0 of 0|recompile/);
  assert.equal(describeReconcile({ operations: [{ verdict: "refused", final: true }, { verdict: "refused", final: true }] }).verdict, "refused");

  // Mixed: some refused, the rest published.
  const partial = describeReconcile({ operations: [{ verdict: "refused", final: true }, { verdict: "applied", final: true, records: [{ landed: true }] }] });
  assert.equal(partial.verdict, "partial");
  assert.equal(partial.text, "1 of 2 images in this capture weren't published because they were unavailable; the others were published. Try capturing again.");

  // Mixed with an unconfirmed operation: unresolved, the refusal stated, its records not counted.
  const mixed = describeReconcile({ operations: [{ verdict: "refused", final: true }, { verdict: "unresolved", final: false, records: [{ landed: false, found: false }] }] });
  assert.equal(mixed.verdict, "unresolved");
  assert.match(mixed.text, /^1 of 2 images in this capture weren't published because they were unavailable\. Couldn't confirm this save: 0 of 1 records/);
  const early = describeReconcile({ operations: [{ verdict: "refused", final: true }, { verdict: "too-early", retryAfter: "2026-11-22T18:00:00.000Z" }] });
  assert.equal(early.verdict, "too-early");
  assert.match(early.text, /^1 of 2 images .* unavailable\. It's too soon/);

  // A refusal that isn't final is never taken as one.
  assert.equal(describeReconcile({ operations: [{ verdict: "refused", final: false }] }).verdict, "unresolved");
});

// Error handling 3b: a record with the api's reason and recovery is explained
// from them; an older, message-only record by the legacy adapter, exactly as
// before.
const structured = (fields: { reason?: unknown; recovery?: unknown; message?: string }) =>
  describeWriteProblem({ status: "failed", message: fields.message ?? "Error: permission denied", ...fields }, "Graffiticode");
const recovery = (action: string, operation: string | null = null) => ({ action, operation });

// Old, message-only records (before 3a): every one is explained as it always
// was, by the legacy adapter.
const LEGACY_FIXTURES = [
  ...Object.values(W4),
  "system-connection",
  "Error: permission denied (not-granted)",
  "Error: permission denied (fn-not-in-session)",
  "Error: permission denied (connection-disabled)",
  "Error: permission denied (connection-not-found)",
  "Error: Item bank save partial: items write failed (authorization-denied:not-granted)",
  "Error: Item bank save uncertain: socket hang up",
  "Error: the command is pending, read it at /command/c%3A1 (command-not-completed)",
  "Write failed: fetch failed",
  "something unexpected",
];

test("an older, message-only record is explained by the legacy adapter, unchanged", () => {
  for (const message of LEGACY_FIXTURES) {
    assert.deepEqual(failed(message), legacyWriteProblem(message, "Graffiticode"), message);
  }
});

test("a structured reason gives the wording its code always had; its recovery decides Retry", () => {
  for (const [code, message] of Object.entries(W4)) {
    assert.equal(structured({ reason: code, recovery: recovery("none") })!.text, failed(message)!.text, code);
    assert.equal(structured({ reason: code, recovery: recovery("none") })!.retryable, false, code);
    assert.equal(structured({ reason: code, recovery: recovery("retry-same-key") })!.retryable, true, code);
  }
  for (const code of ["system-connection", "not-granted", "fn-not-in-session", "connection-disabled", "connection-not-found", "not-owner", "idempotency-key-reused", "policy-unavailable"]) {
    assert.equal(structured({ reason: code, recovery: recovery("none") })!.text, failed(`Error: permission denied (${code})`)!.text, code);
  }
});

// Review of #148 (1): a known reason's recovery decides, not the table.
test("a known reason with recovery none offers no Retry, and since 4d neither does the older record's mapping", () => {
  const p = structured({ reason: "revision-not-approved", recovery: recovery("none"), message: "Error: permission denied (revision-not-approved)" });
  assert.match(p!.text, /isn't approved for saving/);
  assert.equal(p!.retryable, false);
  assert.equal(canRetryWrite(p, { connectionId: "c1" }, "c1"), false);
  assert.equal(failed("Error: permission denied (revision-not-approved)")!.retryable, false, "an older record follows the shared table (4d)");
});

// Review of #148 (2): without a valid recovery, the outcome comes from the
// message, as for an older record.
test("a reason with a missing or malformed recovery keeps the legacy outcome guidance", () => {
  const message = "Error: Item bank save partial: items write failed (policy-unavailable)";
  for (const bad of [undefined, null, { action: "rm -rf" }, "reconcile"]) {
    const p = structured({ reason: "policy-unavailable", recovery: bad, message });
    assert.match(p!.text, /Only part of this save/, JSON.stringify(bad));
    assert.equal(p!.retryable, false, JSON.stringify(bad));
    assert.equal(isCheckableWrite({ status: "failed", message, reason: "policy-unavailable", recovery: bad }), true, JSON.stringify(bad));
  }
});

// Review of #148 (3): Broker's wrapped reason is explained as the reason it wraps.
test("a wrapped Broker reason gets the wrapped reason's explanation", () => {
  const p = structured({ reason: "authorization-denied:not-granted", recovery: recovery("change-connection"), message: "Error: permission denied (authorization-denied:not-granted)" });
  assert.match(p!.text, /access doesn't include saving/);
  assert.equal(p!.retryable, false);
  assert.match(structured({ reason: "authorization-denied:authorization-denied:connection-disabled", recovery: recovery("none") })!.text, /This connection is disabled/);
});

test("the structured fields decide over the message's wording", () => {
  // A message that names another code (or the word uncertain) doesn't decide.
  const p = structured({ reason: "not-granted", recovery: recovery("change-connection"), message: "Error: uncertain wording (connection-disabled)" });
  assert.match(p!.text, /access doesn't include saving/);
  assert.equal(p!.retryable, false);
  // An uncertain outcome is known from its recovery, whatever the message says.
  const lost = structured({ reason: "compile-response-lost", recovery: recovery("reconcile", "write"), message: "Error: the command is uncertain" });
  assert.match(lost!.text, /uncertain/);
  assert.equal(lost!.retryable, false);
  // A partial command reads its existing outcome; its message names it partial.
  assert.match(structured({ recovery: recovery("read-existing"), message: "Error: the command is partial, read it at /command/x" })!.text, /Only part of this save/);
});

test("a save still running is explained as such, and Retry isn't offered", () => {
  const p = structured({ reason: "preflight-unavailable", recovery: recovery("read-existing", "write"), message: "Error: the command is pending, read it at /command/x" });
  assert.equal(p!.text, "This save hasn't finished yet. Check again in a moment.");
  assert.equal(p!.retryable, false);
});

test("an unknown reason is retryable only when its recovery says to send it again", () => {
  assert.equal(structured({ reason: "some-other-reason", recovery: recovery("retry-same-key"), message: "Error: busy" })!.retryable, true);
  assert.equal(structured({ reason: "some-other-reason", recovery: recovery("none"), message: "Error: no" })!.retryable, false);
  assert.equal(structured({ reason: "some-other-reason", recovery: recovery("none"), message: "Error: no" })!.text, "Error: no");
});

test("fields not of their shape are ignored: the legacy adapter explains the record", () => {
  const message = "Error: permission denied (connection-disabled)";
  assert.deepEqual(structured({ reason: "Not A Reason", recovery: { action: "rm -rf" }, message }), failed(message));
  assert.deepEqual(structured({ reason: 7, recovery: "reconcile", message }), failed(message));
});

test("a structured record is checkable when its recovery is to reconcile, or to read a partial save", () => {
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: the command is uncertain", recovery: recovery("reconcile", "write") }), true);
  // Even when the message doesn't use the word.
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: lost", recovery: recovery("reconcile") }), true);
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: the command is partial", recovery: recovery("read-existing") }), true);
  // Still running: nothing to check yet.
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: the command is pending", recovery: recovery("read-existing") }), false);
  // A refusal, whatever its message says.
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: uncertain wording", recovery: recovery("change-connection") }), false);
  // A confirmed save never is.
  assert.equal(isCheckableWrite({ status: "ok", message: null, recovery: recovery("reconcile") }), false);
  // An older record, by its message, as before.
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: Item bank save partial: items" }), true);
  assert.equal(reconcileTarget({ status: "failed", message: "Error: lost", recovery: recovery("reconcile"), connectionId: "c1", idempotencyKey: "k1" } as any)?.idempotencyKey, "k1");
});

// Error handling step 4b: the command's recorded outcome decides, not the
// message's wording; only a record without a valid outcome is read from it.
test("a recorded outcome tells partial from pending, whatever the message says", () => {
  const rx = recovery("read-existing");
  const partial = describeWriteProblem({ status: "failed", message: "Error: the save stopped part way", recovery: rx, outcome: "partial" }, "Graffiticode");
  assert.match(partial!.text, /Only part of this save/);
  assert.equal(partial!.retryable, false);
  const pending = describeWriteProblem({ status: "failed", message: "Error: the command is partial", recovery: rx, outcome: "pending" }, "Graffiticode");
  assert.match(pending!.text, /hasn't finished yet/);
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: the save stopped part way", recovery: rx, outcome: "partial" }), true);
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: the command is partial", recovery: rx, outcome: "pending" }), false);
  // Uncertain is checkable by its outcome, even with a recovery that wouldn't say so.
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: lost", recovery: rx, outcome: "uncertain" }), true);
  assert.match(describeWriteProblem({ status: "failed", message: "Error: lost", recovery: rx, outcome: "uncertain" }, "Graffiticode")!.text, /uncertain/);
});

test("a failed outcome is explained by its reason, never by the message's wording", () => {
  const problem = describeWriteProblem({ status: "failed", message: "Error: the command is partial (not-granted)", reason: "not-granted", recovery: recovery("read-existing"), outcome: "failed" }, "Graffiticode");
  assert.doesNotMatch(problem!.text, /Only part of this save/);
  assert.match(problem!.text, /access doesn't include saving/);
  assert.equal(isCheckableWrite({ status: "failed", message: "Error: the command is partial", recovery: recovery("read-existing"), outcome: "failed" }), false);
});

test("an outcome not of the set is ignored: the record reads as one without", () => {
  const write = { status: "failed", message: "Error: the command is partial", recovery: recovery("read-existing"), outcome: "exploded" };
  assert.match(describeWriteProblem(write, "Graffiticode")!.text, /Only part of this save/);
  assert.equal(isCheckableWrite(write), true);
  assert.equal(itemWriteFields({ ...write, taskId: "t", at: 1 })!.outcome, null);
  assert.equal(itemWriteFields({ ...write, taskId: "t", at: 1, outcome: "partial" })!.outcome, "partial");
  // A success never carries one, whatever an older record kept.
  assert.equal(itemWriteFields({ status: "ok", taskId: "t", at: 1, outcome: "partial" } as any)!.outcome, null);
});

// Review of #169: a valid outcome decides even without a recovery, and the
// message is then never read for what the item bank holds.
test("each outcome decides without a recovery; failed never reads 'partial' from its message", () => {
  const w = (outcome: string, message = "Error: the command is partial") => ({ status: "failed", message, outcome });
  const text = (outcome: string, message?: string) => describeWriteProblem(w(outcome, message), "Graffiticode")!.text;
  assert.match(text("partial", "Error: stopped part way"), /Only part of this save/);
  assert.match(text("uncertain"), /uncertain/);
  assert.match(text("pending"), /hasn't finished yet/);
  // Failed: the message is shown as it is, never explained as partial, and not retryable.
  const failedProblem = describeWriteProblem(w("failed"), "Graffiticode")!;
  assert.doesNotMatch(failedProblem.text, /Only part of this save/);
  assert.equal(failedProblem.text, "Error: the command is partial");
  assert.equal(failedProblem.retryable, false);
  // Failed with a reason we explain: the reason's wording.
  assert.match(describeWriteProblem({ ...w("failed"), reason: "connection-disabled" }, "Graffiticode")!.text, /disabled/);
  // Completed on a failed record (not expected from the api): no outcome guidance, no parse.
  assert.doesNotMatch(text("completed"), /Only part of this save/);
  // Checkability agrees with the explanation for every outcome.
  assert.deepEqual(["partial", "uncertain", "pending", "failed", "completed"].map(o => isCheckableWrite(w(o))), [true, true, false, false, false]);
});

test("every lastWrite selection in the console's fetchers asks for outcome", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../utils/swr/fetchers.ts", import.meta.url), "utf8");
  const { LAST_WRITE_SELECTION } = await import("../utils/swr/fetchers");
  assert.match(LAST_WRITE_SELECTION, /\boutcome\b/);
  // No query spells its own lastWrite selection: each uses the shared one.
  assert.equal((source.match(/lastWrite \{/g) ?? []).length, 1, "only LAST_WRITE_SELECTION selects lastWrite");
  assert.ok((source.match(/\$\{LAST_WRITE_SELECTION\}/g) ?? []).length >= 4);
});

// Review of #169, round 2: every outcome with every recovery (and none). A
// terminal outcome (failed, completed) is never retried with its spent key and
// never worded as uncertain, partial or pending; the explanation and
// checkability agree in every combination.
test("each outcome decides over each recovery; terminal outcomes are never retried or worded as in progress", () => {
  const RECOVERIES = ["retry-same-key", "reconcile", "read-existing", "none", null];
  const IN_PROGRESS = /uncertain|Only part of this save|hasn't finished yet/;
  for (const outcome of ["failed", "completed", "partial", "uncertain", "pending"]) {
    for (const action of RECOVERIES) {
      const write = { status: "failed", message: "Error: the command is partial and uncertain", reason: "policy-unavailable", outcome, ...(action ? { recovery: recovery(action, "write") } : {}) };
      const problem = describeWriteProblem(write, "Graffiticode")!;
      const checkable = isCheckableWrite(write);
      const at = `${outcome} + ${action ?? "no recovery"}`;
      if (outcome === "failed" || outcome === "completed") {
        assert.equal(problem.retryable, false, at);
        assert.doesNotMatch(problem.text, IN_PROGRESS, at);
        assert.match(problem.text, /didn't respond in time/, `${at}: explained by its reason`);
        assert.equal(checkable, false, at);
        assert.equal(canRetryWrite(problem, { connectionId: "c1" }, "c1"), false, `${at}: no same-key Retry`);
      } else {
        assert.equal(problem.retryable, false, at);
        assert.equal(checkable, outcome !== "pending", at);
        assert.match(problem.text, { partial: /Only part of this save/, uncertain: /uncertain/, pending: /hasn't finished yet/ }[outcome]!, at);
      }
    }
  }
});

test("a terminal outcome whose reason isn't one we explain shows its message as it is, never parsed", () => {
  for (const action of ["retry-same-key", "reconcile", "read-existing", "none", null]) {
    const write = { status: "failed", message: "Error: the command is partial", outcome: "failed", ...(action ? { recovery: recovery(action) } : {}) };
    const problem = describeWriteProblem(write, "Graffiticode")!;
    assert.deepEqual([problem.text, problem.retryable, isCheckableWrite(write)], ["Error: the command is partial", false, false], String(action));
  }
});
