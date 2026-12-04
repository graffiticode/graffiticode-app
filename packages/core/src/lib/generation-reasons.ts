// Generation failures in the shared vocabulary (error handling step 4d, owner
// decision 4). A generation job's failure keeps its own public code, message
// and `retryable` exactly as before; its canonical reason, the registered one
// that code means, is carried beside it as `reason`. Each app code is mapped
// here explicitly. A code that is itself a registered reason (a diagnostic's
// code a repair stopped on, a respondent refusal) is its own reason. A code
// with no registered reason carries none: it would be listed in
// GENERATION_CODES_WITHOUT_REASON until graffiticode common registers one.
// The reason never decides recovery: a terminal generation failure keeps
// recovery `none` (generation-jobs.ts generationFailureOf), and starting
// another generation stays a separate action.
import { canonicalReason, isRegisteredReason } from "./failure-table.js";

export const GENERATION_REASON_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  // The job's deadline passed before the worker finished.
  deadline_exceeded: "deadline-exceeded",
  // Every dispatch attempt failed to start the job: the service couldn't take it.
  dispatch_exhausted: "unavailable",
  // The act-as grant was refused definitively (4xx) (graffiticode#526).
  credentials_refused: "credentials-refused",
  // The model's program didn't compile, with no diagnostic code (graffiticode#526).
  generation_failed: "generation-failed",
  // Repair stopped: the compiler's output failed its schema (graffiticode#526).
  "compiler-output-invalid": "compiler-output-invalid",
  // Repair stopped with no diagnostic code (graffiticode#526).
  "verification-failed": "verification-failed",
  // The request fit none of the installation's languages (graffiticode#541).
  out_of_scope: "out-of-scope",
});

// App codes with no registered reason yet. Each needs a reason in
// graffiticode common before it can carry one; until then it carries none.
// Empty since graffiticode#526 registered the last four.
export const GENERATION_CODES_WITHOUT_REASON: readonly string[] = Object.freeze([]);

// The canonical reason a generation failure's code means, or null.
export const generationReasonOf = (code: unknown): string | null => {
  if (typeof code !== "string") return null;
  const alias = Object.prototype.hasOwnProperty.call(GENERATION_REASON_ALIASES, code) ? GENERATION_REASON_ALIASES[code] : null;
  const candidate = alias ?? code;
  return isRegisteredReason(candidate) ? canonicalReason(candidate) : null;
};
