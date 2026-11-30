// Plain-language reasons for a failed or skipped write through a connection
// (an item's lastWrite). The recorded message is whatever the compile, policy
// or broker said; policy refusals carry their reason code in it, e.g.
// "permission denied (system-connection)". Browser-safe, with no installation
// state of its own: the caller passes the installation's name (in a browser,
// from its public configuration).
import { isReason, recoveryOf } from "./public-error.js";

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

type LastWriteLike = { status?: string | null; message?: string | null } | null | undefined;

const has = (message: string, ...codes: string[]) =>
  codes.some(code => new RegExp(`(^|[^A-Za-z-])${code}([^A-Za-z-]|$)`).test(message));

export function describeWriteProblem(write: LastWriteLike, brandName: string): WriteProblem | null {
  if (!write || (write.status !== "failed" && write.status !== "skipped")) return null;
  const message = write.message || "";
  if (write.status === "skipped" || message === "no-connection") {
    return { headline: "Not saved to the item bank", text: "no Learnosity connection. Add one in Settings.", retryable: false };
  }
  const failed = (text: string, retryable: boolean): WriteProblem =>
    ({ headline: "Not saved to the Learnosity item bank", text, retryable });
  // What the item bank holds comes first: a partial or uncertain save says
  // more than its cause (a partial save stopped by a revoked permission still
  // wrote its first part).
  if (has(message, "partial")) {
    // Retrying reuses the save's idempotency key, which only returns the same
    // partial outcome.
    return failed("Only part of this save was written to the item bank. Check the item bank; to save again, recompile the item (the parts already written are written again).", false);
  }
  if (has(message, "uncertain")) {
    // Retrying reuses the save's idempotency key, which only returns the same
    // uncertain outcome; Recompile writes again under a new one.
    return failed("The save is uncertain — it may or may not have been written. Check the item bank; to save again anyway, recompile the item (the write may repeat).", false);
  }
  if (has(message, "system-connection")) {
    return failed(`This is ${brandName}'s preview account; it can't write to an item bank. Add your own Learnosity connection in Settings.`, false);
  }
  if (has(message, "not-granted", "fn-not-in-session")) {
    // The owner's own settings for the connection refuse it the same way a
    // narrower share does.
    return failed("This connection's access doesn't include saving to the item bank for this language. If it's your connection, change your access under Settings → Connections; if it was shared with you, ask its owner.", false);
  }
  if (has(message, "connection-disabled")) {
    return failed("This connection is disabled.", false);
  }
  if (has(message, "connection-not-found", "not-owner")) {
    return failed("This connection is no longer available to you.", false);
  }
  // Chain admission and contract v2 (capability W4). Each refusal names its
  // reason code in the recorded message (resolvers.ts errorMessages).
  if (has(message, "invocation-incompatible")) {
    // The save's idempotency key belongs to a run from before the W4 cutover,
    // which can't be resumed: Retry reuses that key and fails the same way.
    return failed("This save started before a security update and can't be resumed. Recompile the item to save it again (the write may repeat).", false);
  }
  if (has(message, "pinned-revision-unavailable")) {
    return failed("The language version this save started on has been retired. Recompile the item to save it again (the write may repeat).", false);
  }
  if (has(message, "plan-mismatch", "idempotency-key-reused")) {
    return failed("This save's inputs changed after it started. Recompile the item to save it again.", false);
  }
  if (has(message, "stage-not-pinnable")) {
    return failed("This item's pipeline includes a language that can't write through a connection.", false);
  }
  if (has(message, "language-override-refused")) {
    return failed("You have a language-server override set for this language, and saves through a connection can't use one. Remove the override, then retry.", true);
  }
  if (has(message, "revision-not-approved")) {
    return failed("This language's server version isn't approved for saving through a connection. Try again later; if it persists, contact support.", true);
  }
  if (has(message, "preflight-unavailable", "token-expiring", "policy-unavailable")) {
    return failed("A service didn't respond in time. Try again in a moment.", true);
  }
  return failed(message || "unknown error", true);
}

// Reconciliation (capability W5, WRITE-02): an uncertain or partial save can
// be checked against the item bank. Broker looks for the save's own mark on
// each record it wrote: if every record carries it, the save is confirmed;
// otherwise it stays unconfirmed, and a new save may repeat effects.
export const isCheckableWrite = (write: LastWriteLike) =>
  Boolean(write && write.status === "failed" && write.message && has(write.message, "uncertain", "partial"));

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
