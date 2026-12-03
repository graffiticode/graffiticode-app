// Plain-language reasons for a failed or skipped write through a connection
// (an item's lastWrite). The recorded message is whatever the compile, policy
// or broker said; policy refusals carry their reason code in it, e.g.
// "permission denied (system-connection)". Browser-safe, with no installation
// state of its own: the caller passes the installation's name (in a browser,
// from its public configuration).
import { isReason, outcomeOf, recoveryOf, type CommandOutcome } from "./public-error.js";
import { recoveryFor, underlyingReason } from "./failure-table.js";

export type WriteProblem = {
  // "Not saved to …", to lead the reason with.
  headline: string;
  // Why, in plain language.
  text: string;
  // Whether Retry (the same write through the same connection) can help.
  retryable: boolean;
};

// Retry writes through the CURRENT connection: it helps when there is one and
// either the problem is retryable or the current connection has changed since.
export const canRetryWrite = (
  problem: WriteProblem | null,
  write: { connectionId?: string | null } | null | undefined,
  currentConnectionId: string | null | undefined,
) => Boolean(problem && currentConnectionId && (problem.retryable || currentConnectionId !== (write?.connectionId ?? null)));

// `reason` and `recovery` (error handling 3a/3b): what the api reported for a
// failed write, recorded on new writes. An older record has only `message`.
// `outcome` (step 4b): the command's recorded outcome, on writes that ran one.
type LastWriteLike = { status?: string | null; message?: string | null; reason?: unknown; recovery?: unknown; outcome?: unknown } | null | undefined;

const has = (message: string, ...codes: string[]) =>
  codes.some(code => new RegExp(`(^|[^A-Za-z-])${code}([^A-Za-z-]|$)`).test(message));

// Why a refusal happened, by its reason, in the order the explanations have
// always been chosen. A structured record matches its `reason` against
// `codes`; an older one (legacyWriteProblem) finds the codes in its message.
// Only the wording is here: whether Retry can help is the shared table's
// (failure-table.ts recoveryFor), for a structured record from its recorded
// recovery and for an older one from the code its message names (step 4d).
const REASON_PROBLEMS: readonly { codes: readonly string[]; problem: (brandName: string) => { text: string } }[] = [
  { codes: ["system-connection"], problem: brandName => ({ text: `This is ${brandName}'s preview account; it can't write to an item bank. Add your own Learnosity connection in Settings.` }) },
  // The owner's own settings for the connection refuse it the same way a
  // narrower share does.
  { codes: ["not-granted", "fn-not-in-session"], problem: () => ({ text: "This connection's access doesn't include saving to the item bank for this language. If it's your connection, change your access under Settings → Connections; if it was shared with you, ask its owner." }) },
  { codes: ["connection-disabled"], problem: () => ({ text: "This connection is disabled." }) },
  { codes: ["connection-not-found", "not-owner"], problem: () => ({ text: "This connection is no longer available to you." }) },
  // Chain admission and contract v2 (capability W4).
  // The save's idempotency key belongs to a run from before the W4 cutover,
  // which can't be resumed: Retry reuses that key and fails the same way.
  { codes: ["invocation-incompatible"], problem: () => ({ text: "This save started before a security update and can't be resumed. Recompile the item to save it again (the write may repeat)." }) },
  { codes: ["pinned-revision-unavailable"], problem: () => ({ text: "The language version this save started on has been retired. Recompile the item to save it again (the write may repeat)." }) },
  { codes: ["plan-mismatch", "idempotency-key-reused"], problem: () => ({ text: "This save's inputs changed after it started. Recompile the item to save it again." }) },
  { codes: ["stage-not-pinnable"], problem: () => ({ text: "This item's pipeline includes a language that can't write through a connection." }) },
  { codes: ["language-override-refused"], problem: () => ({ text: "You have a language-server override set for this language, and saves through a connection can't use one. Remove the override, then recompile to start a new save." }) },
  { codes: ["revision-not-approved"], problem: () => ({ text: "This language's server version isn't approved for saving through a connection. Try again later; if it persists, contact support." }) },
  { codes: ["preflight-unavailable", "token-expiring", "policy-unavailable"], problem: () => ({ text: "A service didn't respond in time. Try again in a moment." }) },
];

const PARTIAL_TEXT = "Only part of this save was written to the item bank. Check the item bank; to save again, recompile the item (the parts already written are written again).";
const UNCERTAIN_TEXT = "The save is uncertain — it may or may not have been written. Check the item bank; to save again anyway, recompile the item (the write may repeat).";
const PENDING_TEXT = "This save hasn't finished yet. Check again in a moment.";
const SKIPPED: WriteProblem = { headline: "Not saved to the item bank", text: "no Learnosity connection. Add one in Settings.", retryable: false };
const failedWith = (text: string, retryable: boolean): WriteProblem => ({ headline: "Not saved to the Learnosity item bank", text, retryable });

// A record's structured fields, used only when it has a valid recovery: the
// recovery decides the outcome and whether Retry can help, the reason only
// the wording. Without one (missing or malformed), the record is explained as
// an older one is, its outcome from its message, whatever its reason
// (review of #148: a partial save keeps its partial guidance).
const structuredOf = (write: NonNullable<LastWriteLike>) => {
  const recovery = recoveryOf(write.recovery);
  if (!recovery) return null;
  return { recovery, reason: isReason(write.reason) ? write.reason : null };
};

// Broker wraps the reason it was refused with (`authorization-denied:<reason>`);
// the explanation is the wrapped reason's (failure-table.ts underlyingReason).
// The recorded reason is kept as it is.

// The partial outcome has no recovery of its own (a partial command reads
// existing, as a pending one does). A record with its command's recorded
// outcome (step 4b) is told apart by that; only an older record, or one whose
// write ran no command, is read from its message (the legacy reader).
const saysPartial = (message: string) => has(message, "partial");

// What a write's recorded outcome alone establishes about the item bank: an
// uncertain save may or may not have been written, a partial one was written
// in part, and a pending one hasn't finished. A failed or completed outcome
// says nothing more than the failure's own reason, which explains it.
// Retrying reuses the save's idempotency key, which only returns the same
// outcome; Recompile writes again under a new one.
const outcomeProblem = (outcome: CommandOutcome): WriteProblem | null => {
  switch (outcome) {
  case "uncertain": return failedWith(UNCERTAIN_TEXT, false);
  case "partial": return failedWith(PARTIAL_TEXT, false);
  case "pending": return failedWith(PENDING_TEXT, false);
  default: return null;
  }
};

export function describeWriteProblem(write: LastWriteLike, brandName: string): WriteProblem | null {
  if (!write || (write.status !== "failed" && write.status !== "skipped")) return null;
  const message = write.message || "";
  if (write.status === "skipped" || message === "no-connection") return SKIPPED;
  // A validated outcome overrides the message's wording.
  const outcome = outcomeOf(write.outcome);
  const byOutcome = outcome ? outcomeProblem(outcome) : null;
  if (byOutcome) return byOutcome;
  // A terminal outcome (failed, completed) decides, whatever the recovery or
  // message says (review of #169): it is explained by its reason, never as
  // uncertain, partial or pending, and never retried with its key, which is
  // spent (it only returns the same result; Recompile writes again).
  if (outcome) return outcomeReasonProblem(isReason(write.reason) ? write.reason : null, message, brandName);
  const structured = structuredOf(write);
  return structured ? structuredWriteProblem(structured, message, brandName) : legacyWriteProblem(message, brandName);
}

// A record with the api's recovery (error handling 3b): what the item bank
// holds comes first, from the recovery (reconcile: uncertain; read-existing:
// partial, or still running). Otherwise the reason (the one it wraps, for
// Broker's) picks the explanation's wording, and the recovery alone decides
// whether Retry can help: only retry-same-key sends the same write again.
// Only for a record without a valid outcome (describeWriteProblem decides any
// record with one first).
function structuredWriteProblem({ recovery, reason }: { recovery: NonNullable<ReturnType<typeof recoveryOf>>; reason: string | null }, message: string, brandName: string): WriteProblem {
  // Retrying reuses the save's idempotency key, which only returns the same
  // outcome; Recompile writes again under a new one.
  if (recovery.action === "reconcile") return failedWith(UNCERTAIN_TEXT, false);
  if (recovery.action === "read-existing") return failedWith(saysPartial(message) ? PARTIAL_TEXT : PENDING_TEXT, false);
  const retryable = recovery.action === "retry-same-key";
  const underlying = reason ? underlyingReason(reason) : null;
  const known = underlying ? REASON_PROBLEMS.find(entry => entry.codes.includes(underlying)) : undefined;
  return failedWith(known ? known.problem(brandName).text : (message || "unknown error"), retryable);
}

// A failed or completed outcome, with or without a recovery: its reason, when it names
// one we explain, picks the wording; otherwise the message is shown as it is,
// never parsed for an outcome. The command ended, so retrying its key only
// returns the same result: not retryable (Recompile writes again).
function outcomeReasonProblem(reason: string | null, message: string, brandName: string): WriteProblem {
  const underlying = reason ? underlyingReason(reason) : null;
  const known = underlying ? REASON_PROBLEMS.find(entry => entry.codes.includes(underlying)) : undefined;
  return failedWith(known ? known.problem(brandName).text : (message || "unknown error"), false);
}

// Whether the same write may be sent again, for the code an older record's
// message names: the shared table's recovery for that reason in a write.
const legacyRetryable = (code: string) => recoveryFor(code, { operation: "write" }).action === "retry-same-key";

// An older record, with only its message (before error handling 3a): the
// explanation is read from the codes the message names, as it always was.
// Kept for every record written before reason and recovery were recorded.
export function legacyWriteProblem(message: string, brandName: string): WriteProblem {
  // What the item bank holds comes first: a partial or uncertain save says
  // more than its cause (a partial save stopped by a revoked permission still
  // wrote its first part).
  // Retrying reuses the save's idempotency key, which only returns the same
  // partial outcome.
  if (saysPartial(message)) return failedWith(PARTIAL_TEXT, false);
  // Retrying reuses the save's idempotency key, which only returns the same
  // uncertain outcome; Recompile writes again under a new one.
  if (has(message, "uncertain")) return failedWith(UNCERTAIN_TEXT, false);
  // Each refusal names its reason code in the recorded message (resolvers.ts errorMessages).
  for (const entry of REASON_PROBLEMS) {
    const code = entry.codes.find(c => has(message, c));
    if (code) return failedWith(entry.problem(brandName).text, legacyRetryable(code));
  }
  // A message naming no known code: nothing establishes that sending the same
  // write again is safe, so Retry isn't offered (the shared table's rule for an
  // unknown reason). Recompile still writes again under a new key.
  return failedWith(message || "unknown error", false);
}

// Reconciliation (capability W5, WRITE-02): an uncertain or partial save can
// be checked against the item bank. Broker looks for the save's own mark on
// each record it wrote: if every record carries it, the save is confirmed;
// otherwise it stays unconfirmed, and a new save may repeat effects.
// A record with a recovery (3b) is checkable when that recovery is to
// reconcile (uncertain), or to read the existing outcome of a partial save; an
// older record, when its message names either.
// A record with its command's recorded outcome (step 4b) is checkable exactly
// when that outcome is uncertain or partial, whatever its message says.
export const isCheckableWrite = (write: LastWriteLike) => {
  if (!write || write.status !== "failed") return false;
  const outcome = outcomeOf(write.outcome);
  if (outcome) return outcome === "uncertain" || outcome === "partial";
  const recovery = recoveryOf(write.recovery);
  const message = write.message || "";
  if (recovery) return recovery.action === "reconcile" || (recovery.action === "read-existing" && saysPartial(message));
  return Boolean(message && has(message, "uncertain", "partial"));
};

// What to check, from an item's lastWrite: the exact attempt's connection and
// idempotency key (a recompile's fresh key replaces the earlier one), never
// a key derived again.
export const reconcileTarget = (write: (LastWriteLike & { connectionId?: string | null; idempotencyKey?: string | null }) | null | undefined) =>
  isCheckableWrite(write) && write?.connectionId && write?.idempotencyKey
    ? { connectionId: write.connectionId, idempotencyKey: write.idempotencyKey }
    : null;

// An item's stored lastWrite as the GraphQL ItemWrite parent. It keeps the
// idempotency key, which the schema hides, so the checkable resolver can see
// it (reconcileTarget), and passes confirmed and the latest check through.
type StoredLastWrite = NonNullable<LastWriteLike> & {
  taskId?: string;
  connectionId?: string | null;
  at?: number | string;
  idempotencyKey?: string | null;
  confirmed?: boolean;
  reconcile?: { verdict: string; text: string; at: number | string } | null;
};
export const itemWriteFields = (write: StoredLastWrite | null | undefined) =>
  write?.taskId
    ? {
      taskId: write.taskId,
      connectionId: write.connectionId ?? null,
      status: write.status,
      message: write.message ?? null,
      at: String(write.at),
      idempotencyKey: write.idempotencyKey ?? null,
      confirmed: write.confirmed ?? null,
      reconcile: write.reconcile
        ? { verdict: write.reconcile.verdict, text: write.reconcile.text, at: String(write.reconcile.at) }
        : null,
      // Error handling 3a: a failed write's only (a success, a confirmed
      // save or a skip has none, whatever an older record kept); an older
      // record, or a value not of its shape, reads as null.
      reason: write.status === "failed" && isReason((write as { reason?: unknown }).reason) ? (write as { reason: string }).reason : null,
      recovery: write.status === "failed" ? recoveryOf((write as { recovery?: unknown }).recovery) : null,
      // Step 4b: the command's recorded outcome, on a failed write that ran
      // one; null otherwise, or for a value not of its shape.
      outcome: write.status === "failed" ? outcomeOf((write as { outcome?: unknown }).outcome) : null,
    }
    : null;

type ReconcileRecord = { landed?: boolean; matches?: boolean; found?: boolean };
type ReconcileOperation = { verdict?: string; final?: boolean; reason?: string; retryAfter?: string; records?: ReconcileRecord[] };

export type ReconcileSummary = {
  // applied: confirmed in the item bank. refused: a capture Broker refused
  // definitively because its staged image was unavailable (C5d,
  // docs/c5d-refusal-and-hold-plan.md decision 5), so nothing of it was
  // published; partial: some of a capture's operations refused, the rest
  // published. Anything else leaves the save unconfirmed.
  verdict: "applied" | "unresolved" | "too-early" | "refused" | "partial";
  text: string;
  retryAfter?: string;
};

// A refusal is final only as Broker answers it: verdict refused, final true.
const isRefused = (o: ReconcileOperation) => o.verdict === "refused" && o.final === true;
const isApplied = (o: ReconcileOperation) => o.verdict === "applied" && o.final === true;

export function describeReconcile(result: { operations?: ReconcileOperation[] } | null | undefined): ReconcileSummary {
  const all = Array.isArray(result?.operations) ? result.operations : [];
  if (all.length > 0 && all.every(isApplied)) {
    return { verdict: "applied", text: "Confirmed: this save is in the item bank." };
  }
  // C5d: a capture Broker refused, wholly or in part. Its refused operations
  // published nothing and never will; they aren't records to count below.
  const refused = all.filter(isRefused).length;
  if (refused > 0 && refused === all.length) {
    return { verdict: "refused", text: "This capture wasn't published because its image was unavailable. Try capturing again." };
  }
  if (refused > 0 && all.every(o => isRefused(o) || isApplied(o))) {
    return {
      verdict: "partial",
      text: `${refused} of ${all.length} images in this capture weren't published because they were unavailable; the others were published. Try capturing again.`,
    };
  }
  const refusedNote = refused > 0
    ? `${refused} of ${all.length} images in this capture weren't published because they were unavailable. `
    : "";
  const ops = all.filter(o => !isRefused(o));
  const early = ops.filter(o => o.verdict === "too-early" && o.retryAfter);
  if (early.length) {
    const retryAfter = early.map(o => o.retryAfter as string).sort().at(-1) as string;
    return { verdict: "too-early", text: `${refusedNote}It's too soon to check this save; the item bank may still be applying it. Try again in a minute.`, retryAfter };
  }
  if (ops.some(o => o.reason === "no-evidence" || o.reason === "evidence-format-unknown")) {
    return { verdict: "unresolved", text: `${refusedNote}This save was made before saves could be checked, so it can't be confirmed from the item bank. Look for the item in Learnosity; to save again, recompile the item (the write may repeat).` };
  }
  if (ops.some(o => o.reason === "read-failed")) {
    return { verdict: "unresolved", text: `${refusedNote}The item bank couldn't be read just now. Try the check again in a moment.` };
  }
  const records = ops.flatMap(o => o.records ?? []);
  const landed = records.filter(r => r.landed).length;
  const differs = records.some(r => r.found && !r.matches);
  return {
    verdict: "unresolved",
    text: `${refusedNote}Couldn't confirm this save: ${landed} of ${records.length} records in the item bank carry its mark` +
      `${differs ? ", and the item bank now holds different content" : ""}. ` +
      "To save again, recompile the item (the write may repeat).",
  };
}

// Why a check couldn't run, in plain language, from Policy's or Broker's
// reason code.
export function describeReconcileRefusal(reason: string | null | undefined): string {
  switch (reason) {
  case "receipt-not-found":
  case "invocation-not-found":
    return "This save isn't in the records any more, so it can't be checked.";
  case "not-granted":
  case "not-owner":
    return "Your access to this connection no longer covers saving, so you can't check this save.";
  case "connection-not-found":
  case "connection-disabled":
  case "no-credential":
    return "This connection is no longer available, so the save can't be checked.";
  case "credential-binding-mismatch":
    return "This connection's credentials have changed since the save, so it can't be checked.";
  case "unavailable":
  case "policy-unavailable":
  case undefined:
  case null:
    return "The check couldn't run just now. Try again in a moment.";
  default:
    return `The check couldn't run (${reason}).`;
  }
}
