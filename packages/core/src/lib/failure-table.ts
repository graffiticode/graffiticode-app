// The shared failure table (error handling step 4d): reasons, categories,
// statuses and recovery rules, read from graffiticode's generated
// failures.json, vendored with its pin in ../failure-table (see
// scripts/vendor-failure-table.mjs). The same file the Rust kernel reads, so
// the app, the api and the kernel decide from one table. The functions below
// port common/src/failures.ts (specOf, classify, recoveryFor) and the
// reason/category/recovery part of common/src/public-error.ts toPublicError.
// test/failure-table.test.ts checks every shared fixture against them.
import table from "../failure-table/failures.json" with { type: "json" };
import pin from "../failure-table/pin.json" with { type: "json" };
import type { FailureCategory, Recovery, RecoveryAction } from "./public-error.js";

type Spec = { category: FailureCategory; status: number; recovery?: RecoveryAction | { read: RecoveryAction; write: RecoveryAction }; message?: string };

export const FAILURE_TABLE = table as unknown as {
  version: number;
  categories: FailureCategory[];
  recoveryActions: RecoveryAction[];
  wrappers: string[];
  aliases: Record<string, string>;
  recordedStateRecovery: Record<string, RecoveryAction>;
  specs: Record<string, Spec>;
};
export const FAILURE_TABLE_PIN = pin as { repository: string; commit: string; files: Record<string, { path: string; sha256: string }> };

// A table's own entry, never an inherited one: a reason named "constructor"
// or "__proto__" is simply unknown (common ownEntry).
const own = <T>(record: Record<string, T>, key: unknown): T | undefined =>
  (typeof key === "string" && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined);

// The category every HTTP status falls in for a reason that names none of its
// own (common STATUS_FOR_CATEGORY). A spec's own status wins (rate-limited 429,
// command-not-found 404).
export const STATUS_FOR_CATEGORY: Readonly<Record<FailureCategory, number>> = Object.freeze({
  authentication: 401, permission: 403, malformed: 400, conflict: 409, unavailable: 503,
});

export const underlyingReason = (reason: string): string => {
  for (const prefix of FAILURE_TABLE.wrappers) {
    if (reason.startsWith(prefix)) return underlyingReason(reason.slice(prefix.length));
  }
  return reason;
};
export const canonicalReason = (reason: string): string => own(FAILURE_TABLE.aliases, reason) ?? reason;

// The spec of a registered reason (wrapped or aliased), or undefined.
export const specOf = (reason: unknown): Spec | undefined =>
  (typeof reason === "string" ? own(FAILURE_TABLE.specs, canonicalReason(underlyingReason(reason))) : undefined);

export const isRegisteredReason = (reason: unknown): reason is string => specOf(reason) !== undefined;

export const classify = (reason: unknown): { category: FailureCategory; classified: boolean } => {
  const spec = specOf(reason);
  return spec ? { category: spec.category, classified: true } : { category: "unavailable", classified: false };
};

// The HTTP status for a reason in a category (common statusFor, #523). The
// category, when a valid one is given, was decided where the failure was read
// and is kept; otherwise the reason's (unavailable for an unregistered one). A
// registered reason's own status (rate-limited 429, command-not-found 404)
// applies only while that is still its category: a reason reclassified
// upstream gets its category's status.
export const statusFor = (reason: unknown, category?: unknown): number => {
  const kept = typeof category === "string" && (FAILURE_TABLE.categories as string[]).includes(category) ? category as FailureCategory : classify(reason).category;
  const spec = specOf(reason);
  return spec && spec.category === kept ? spec.status : STATUS_FOR_CATEGORY[kept];
};

// The recovery for a reason in an operation (common recoveryFor). A recorded
// state decides first; a failed record's retry-same-key is none (its key names
// a finished command, which a resend only returns).
export const recoveryFor = (reason: unknown, { operation = null, recordedState = null, temporary = false }: { operation?: string | null; recordedState?: string | null; temporary?: boolean } = {}): Recovery => {
  if (recordedState !== null && recordedState !== undefined && recordedState !== "failed") {
    return { action: own(FAILURE_TABLE.recordedStateRecovery, recordedState) ?? "read-existing", operation };
  }
  const rule = specOf(reason)?.recovery;
  let action: RecoveryAction;
  if (!rule) action = temporary === true ? "retry-same-key" : "none";
  else if (typeof rule === "string") action = rule;
  else action = operation === "read" ? rule.read : rule.write;
  if (recordedState === "failed" && action === "retry-same-key") action = "none";
  return { action, operation };
};

const categoryForStatus = (status: number): FailureCategory => {
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 409) return "conflict";
  if (status >= 400 && status < 500 && status !== 429) return "malformed";
  return "unavailable";
};

// The classification part of common's toPublicError: the registered reason
// (an unregistered one isn't echoed), its category (a valid given one is kept,
// owner decision 2), its recovery and the compatibility `retryable`.
export const publicFieldsOf = (error: unknown, options: { operation?: string | null; recordedState?: string | null; temporary?: boolean } = {}) => {
  const err = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const given = typeof err.reason === "string" && err.reason ? err.reason : typeof err.code === "string" && err.code ? err.code : null;
  const reason = given && specOf(given) ? canonicalReason(given) : null;
  const statusCode = typeof err.statusCode === "number" ? err.statusCode : typeof err.status === "number" ? err.status : null;
  const category: FailureCategory = typeof err.category === "string" && (FAILURE_TABLE.categories as string[]).includes(err.category)
    ? err.category as FailureCategory
    : given ? classify(given).category : statusCode ? categoryForStatus(statusCode) : "unavailable";
  const recovery = recoveryFor(reason, options);
  return { reason, category, recovery, retryable: recovery.action === "retry-same-key" };
};
