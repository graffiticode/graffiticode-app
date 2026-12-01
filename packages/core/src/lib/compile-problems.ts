// What the console shows for a compile's diagnostics and for a request that
// failed (error handling proposal, step 3d). Browser-safe: no installation
// state.
//
// A diagnostic keeps every field the api sent that the console can use: its
// position, code, registered reason, category, severity and recovery. A
// diagnostic with no position is still shown (a banner, not a mark in the
// code): it is often the only one there is, e.g. a lost or refused compile.
//
// A request failure is the data fetch itself failing (a GraphQL error, a
// network error), told apart from the compile's own diagnostics: the console
// says so explicitly, even while it still shows the data it had before, and
// its next action comes from the error's recovery.
import { categoryOf, isReason, recoveryOf, type Recovery } from "./public-error.js";

export type Diagnostic = {
  message: string;
  from: number;
  to: number;
  code?: string;
  reason?: string;
  category?: string;
  severity?: string;
  recovery?: Recovery;
};

const TOKEN = /^[a-z0-9_:-]{1,64}$/i;
const SEVERITY = /^[a-z]{1,16}$/;
const position = (value: unknown): number => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : -1;
};
const messageOf = (value: unknown): string =>
  typeof value === "string" ? value
    : value && typeof value === "object" && typeof (value as { message?: unknown }).message === "string" ? (value as { message: string }).message
      : (() => { try { return JSON.stringify(value) ?? "Unknown error"; } catch { return "Unknown error"; } })();

// One diagnostic as the api sent it (an object or a bare string), with only
// the fields of the expected shapes kept.
export function diagnosticOf(value: unknown): Diagnostic {
  if (!value || typeof value !== "object") return { message: messageOf(value), from: -1, to: -1 };
  const d = value as Record<string, unknown>;
  const category = categoryOf(d.category);
  const recovery = recoveryOf(d.recovery);
  return {
    message: messageOf(d.message ?? d),
    from: position(d.from),
    to: position(d.to),
    ...(typeof d.code === "string" && TOKEN.test(d.code) ? { code: d.code } : {}),
    ...(isReason(d.reason) ? { reason: d.reason } : {}),
    ...(category ? { category } : {}),
    ...(typeof d.severity === "string" && SEVERITY.test(d.severity) ? { severity: d.severity } : {}),
    ...(recovery ? { recovery } : {}),
  };
}

export const diagnosticsOf = (errors: unknown): Diagnostic[] =>
  (Array.isArray(errors) ? errors : []).filter((e) => e !== null && e !== undefined).map(diagnosticOf);

// A mark in the code needs a position; anything else goes in the banner.
export const isPositioned = (d: Diagnostic): boolean => d.from >= 0;

// A warning or a note doesn't block: the program compiled, and what it
// compiled to may be used. Anything else, including a diagnostic with no
// severity (every one from before severity existed), blocks.
export const NON_BLOCKING_SEVERITIES = ["warning", "info"] as const;
export const isBlocking = (d: { severity?: unknown } | null | undefined): boolean =>
  !(d && typeof d === "object" && typeof d.severity === "string" && (NON_BLOCKING_SEVERITIES as readonly string[]).includes(d.severity));
export const hasBlocking = (diagnostics: readonly unknown[] | null | undefined): boolean =>
  Array.isArray(diagnostics) && diagnostics.some((d) => isBlocking(d as { severity?: unknown }));

// What the person can do next, by recovery action. Retry is offered for the
// actions that ask to repeat or re-read, and nowhere else: `none` means don't
// retry automatically.
const NEXT: Record<string, { text: string | null; retry: boolean }> = {
  "retry-same-key": { text: "Try again in a moment.", retry: true },
  "read-existing": { text: "Reload to see the current state.", retry: true },
  "reauthenticate": { text: "Sign in again, then reload.", retry: false },
  "change-connection": { text: "Reconnect, or choose another connection, under Settings → Connections.", retry: false },
  "edit-source": { text: "Fix the code, then compile again.", retry: false },
  "supply-input": { text: "Some input is missing.", retry: false },
  "reconcile": { text: "Check what was written before trying again.", retry: false },
  "repair": { text: "The failed parts may be repaired.", retry: false },
  "none": { text: null, retry: false },
};

export const nextStepOf = (recovery: Recovery | null | undefined): { text: string | null; retry: boolean } =>
  (recovery ? NEXT[recovery.action] ?? NEXT.none : NEXT.none);

export type RequestFailure = {
  message: string;
  reason?: string;
  category?: string;
  // The error's recovery; absent when it carried none (a network error, a
  // resolver's plain error, an error from before 3a).
  recovery?: Recovery;
  // The next step, from the recovery.
  next: string | null;
  // Whether a Retry button belongs: the recovery asks to repeat or re-read;
  // or there is no recovery at all, and re-reading the data is harmless.
  canRetry: boolean;
};

// A failed data request: a graphql-request ClientError (its response's first
// error and that error's extensions), a GraphQL error with extensions, or any
// other thrown value. Only the expected fields are read.
export function requestFailureOf(error: unknown): RequestFailure {
  const e = (error && typeof error === "object" ? error : {}) as Record<string, any>;
  const first = Array.isArray(e.response?.errors) && e.response.errors[0] && typeof e.response.errors[0] === "object" ? e.response.errors[0] : null;
  const source = first ?? e;
  const extensions = source.extensions && typeof source.extensions === "object" ? source.extensions : {};
  const recovery = recoveryOf(extensions.recovery) ?? undefined;
  const category = categoryOf(extensions.category) ?? undefined;
  const reason = isReason(extensions.reason) ? extensions.reason : undefined;
  const raw = typeof source.message === "string" && source.message ? source.message : "";
  // graphql-request appends the whole response to a ClientError's message; the first line is the error.
  const message = (first ? raw : raw.split(": {")[0]).slice(0, 500) || "The data couldn't be loaded.";
  const next = nextStepOf(recovery);
  return {
    message,
    ...(reason ? { reason } : {}),
    ...(category ? { category } : {}),
    ...(recovery ? { recovery } : {}),
    next: next.text,
    canRetry: recovery ? next.retry : true,
  };
}

// Whether a failed request is retried automatically (error handling 3d,
// review of #153): only when its recovery asks to repeat it (retry-same-key),
// and at most AUTOMATIC_RETRY_LIMIT times. `none`, any other recovery, and a
// failure with no recovery at all are never retried automatically; a person
// can still press Retry where canRetry allows it.
export const AUTOMATIC_RETRY_LIMIT = 3;
export const retriesAutomatically = (error: unknown, retryCount: number): boolean =>
  retryCount <= AUTOMATIC_RETRY_LIMIT && requestFailureOf(error).recovery?.action === "retry-same-key";
