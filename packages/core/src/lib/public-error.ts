// The public shape of a failure, as the app reads, records and passes on what
// the api reports (error handling proposal, step 3a). graffiticode-app doesn't
// depend on @graffiticode/common, so its vocabulary is mirrored here from
// common/src/failures.ts (RECOVERY_ACTIONS, FAILURE_CATEGORIES,
// isRecordableReason) and the api's public-error.ts. These only *check* what
// arrives: a value that isn't of the shape is dropped, never stored or shown,
// so a client never sees an upstream body or an unexpected type.

export const PUBLIC_ERROR_VERSION = 1;

export const RECOVERY_ACTIONS = [
  "retry-same-key", // send the same request again, with the same key
  "read-existing", // read the existing command or job before deciding anything
  "reauthenticate", // sign in again, then retry
  "change-connection", // reconnect, or choose another connection
  "edit-source", // the program needs changing
  "supply-input", // input is missing
  "reconcile", // an effect is uncertain: check it from its receipts
  "repair", // eligible failed occurrences may be repaired
  "none", // nothing to do automatically
] as const;
export type RecoveryAction = typeof RECOVERY_ACTIONS[number];
export type Recovery = { action: RecoveryAction; operation: string | null };

export const FAILURE_CATEGORIES = ["authentication", "permission", "malformed", "conflict", "unavailable"] as const;
export type FailureCategory = typeof FAILURE_CATEGORIES[number];

export const NO_RECOVERY: Recovery = Object.freeze({ action: "none", operation: null }) as Recovery;

// A reason as the api reports one: a token of lowercase words joined by
// hyphens, optionally wrapped (`a:b`), at most 128 characters.
const REASON_RE = /^[a-z0-9]+(?:[-:][a-z0-9]+)*$/;
export const isReason = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 128 && REASON_RE.test(value);

export const categoryOf = (value: unknown): FailureCategory | null =>
  (typeof value === "string" && (FAILURE_CATEGORIES as readonly string[]).includes(value) ? value as FailureCategory : null);

// A recovery the api sent, when it is one: a known action, and an operation
// that is a short string or null.
export const recoveryOf = (value: unknown): Recovery | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { action, operation = null } = value as { action?: unknown; operation?: unknown };
  if (typeof action !== "string" || !(RECOVERY_ACTIONS as readonly string[]).includes(action)) return null;
  if (operation !== null && (typeof operation !== "string" || operation.length > 32)) return null;
  return { action: action as RecoveryAction, operation: operation as string | null };
};

// The category an HTTP status implies (common/failures.ts categoryForStatus).
export const categoryForStatus = (status: number): FailureCategory => {
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 409) return "conflict";
  if (status >= 400 && status < 500 && status !== 429) return "malformed";
  return "unavailable";
};

// A command's recorded outcome, as Policy records it and the api reports it
// (`outcome` on POST/GET /command, `command.outcome` in a bridged compile's
// envelope): authoritative for what a write did (error handling step 4b).
// Partial and pending both recover as read-existing; only the outcome tells
// them apart. Anything else is no outcome at all.
export const COMMAND_OUTCOMES = ["completed", "partial", "uncertain", "failed", "pending"] as const;
export type CommandOutcome = typeof COMMAND_OUTCOMES[number];
export const outcomeOf = (value: unknown): CommandOutcome | null =>
  (typeof value === "string" && (COMMAND_OUTCOMES as readonly string[]).includes(value) ? value as CommandOutcome : null);

// What a failure the api reported says, checked: its reason and recovery. From
// an error body (`{ reason, recovery }`), a command's `failure` or
// `pendingReason`, or a diagnostic. Each field only when it is of its shape.
export type PublicFailure = { reason?: string; recovery?: Recovery };
export const publicFailureOf = (value: unknown): PublicFailure => {
  if (!value || typeof value !== "object") return {};
  const { reason, recovery } = value as { reason?: unknown; recovery?: unknown };
  const checked = recoveryOf(recovery);
  return { ...(isReason(reason) ? { reason } : {}), ...(checked ? { recovery: checked } : {}) };
};

// The first of `values` that reports a reason or a recovery.
export const firstPublicFailure = (values: unknown[]): PublicFailure => {
  for (const value of values) {
    const found = publicFailureOf(value);
    if (found.reason || found.recovery) return found;
  }
  return {};
};

// A core error's GraphQL `extensions` (graphql-js copies an error's own
// `extensions`): its existing `code`, and the public fields beside it. The
// app's own codes aren't reasons the api registers, so `reason` is reported
// only when the error carries a reason of the shape.
export const errorExtensions = ({ code, reason = null, category, recovery = NO_RECOVERY }: {
  code: string;
  reason?: string | null;
  category: FailureCategory;
  recovery?: Recovery;
}): Record<string, unknown> => ({
  code,
  version: PUBLIC_ERROR_VERSION,
  ...(isReason(reason) ? { reason } : {}),
  category,
  recovery,
});
