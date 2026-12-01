// Which failed verifications code repair may act on (error handling proposal,
// step 3e). Repair rewrites the program, so it helps only when the program is
// what is wrong. A refused or lost request, an unreachable or offline
// language, a credential the api didn't accept, an outage, and a compiler's
// own invalid output are not the program's fault: repairing them spends a
// model call (or several) and can't succeed.
//
// The origin of a failed verification:
//   "source"           the program's own errors (a parse error, a compile-time
//                      diagnostic): repair may run.
//   "request"          the request failed (refused, lost, unreachable, offline,
//                      unauthenticated, unavailable): no repair.
//   "compiler-output"  the compiler's own output was invalid (a schema
//                      violation, an internal error): no repair.
import { categoryOf, firstPublicFailure, recoveryOf, NO_RECOVERY, type Recovery } from "../public-error.js";
import type { JobFailure } from "../../generation-jobs.js";

export type VerificationOrigin = "source" | "request" | "compiler-output";

// The diagnostics a verification result carries, wherever verifyCode left
// them: `errors` as a list, or wrapped as `{ message, details }`, and any in
// the program's data.
export function diagnosticsOf(vr: any): any[] {
  if (!vr || typeof vr !== "object") return [];
  const errors = Array.isArray(vr.errors) ? vr.errors : Array.isArray(vr.errors?.details) ? vr.errors.details : [];
  const inData = Array.isArray(vr.data?.errors) ? vr.data.errors : [];
  return [...errors, ...inData].filter(d => d && typeof d === "object");
}

// A lost or refused answer, flagged on the envelope by the api's language
// client (lost: responseLost; refused: an answered 4xx). Checked before any
// diagnostic: a lost answer's diagnostic carries no classification at all.
export const unansweredOf = (vr: any): "lost" | "refused" | null =>
  (vr?.responseLost === true || vr?.data?.responseLost === true ? "lost"
    : vr?.refused === true || vr?.data?.refused === true ? "refused"
      : null);

// One diagnostic's origin. An explicit recovery decides first: edit-source is
// the program's; any other action (reauthenticate, change-connection,
// retry-same-key, reconcile, read-existing, none, ...) is not, whatever the
// legacy signals below would say. Without one, a compiler's own invalid output
// (internal, or a schema violation) and a request category (authentication,
// permission, unavailable) are not the program's; anything else is.
export function diagnosticOrigin(d: any): VerificationOrigin {
  const recovery = recoveryOf(d?.recovery);
  if (recovery) return recovery.action === "edit-source" ? "source" : "request";
  if (d?.internal === true || d?.kind === "schema") return "compiler-output";
  const category = categoryOf(d?.category);
  if (category === "authentication" || category === "permission" || category === "unavailable") return "request";
  return "source";
}

// A failed verification's origin: the envelope's lost/refused flags before
// anything else, a mark included; then a mark verifyCode made (a parse error,
// a request that failed); then every diagnostic. "source" only when the
// request was answered and every diagnostic is the program's.
export function verificationOrigin(vr: any): VerificationOrigin {
  if (unansweredOf(vr)) return "request";
  if (vr?.origin === "source" || vr?.origin === "request" || vr?.origin === "compiler-output") return vr.origin;
  const diagnostics = diagnosticsOf(vr);
  if (diagnostics.length === 0) return vr?.error ? "request" : "source";
  const origins = diagnostics.map(diagnosticOrigin);
  if (origins.includes("request")) return "request";
  if (origins.includes("compiler-output")) return "compiler-output";
  return "source";
}

export const repairable = (vr: any): boolean => verificationOrigin(vr) === "source";

// The generation's failure when repair stops on a failure that isn't the
// program's: the api's reason and recovery when a diagnostic carried them;
// otherwise the envelope's (a lost answer is compile-response-lost) or the
// origin. A generation has no same-key replay (update_item starts a new one),
// so a retry-same-key recovery is recorded as none; whether trying again can
// help is `retryable`: a lost answer, an unavailable or offline service.
export function repairStopFailure(vr: any, origin: VerificationOrigin): JobFailure & { recovery: Recovery } {
  const diagnostics = diagnosticsOf(vr);
  const unanswered = unansweredOf(vr);
  // What stopped repair: a request's own error (a refused call: its status,
  // reason and recovery), then the diagnostics that aren't the program's, in
  // order. Never a source diagnostic beside them (review of #151): its code
  // and recovery aren't why repair stopped.
  const blocking = diagnostics.filter(d => diagnosticOrigin(d) !== "source");
  const requestError = vr?.error && typeof vr.error === "object" ? vr.error : null;
  // A lost answer decides as it decided the gate: nothing a diagnostic in it
  // says is the answer's. Never edit-source: the program isn't what stopped this.
  const found = unanswered === "lost" ? {} as ReturnType<typeof firstPublicFailure> : firstPublicFailure([requestError, ...blocking]);
  if (found.recovery?.action === "edit-source") delete found.recovery;
  const first = blocking[0] ?? diagnostics[0];
  const category = categoryOf(requestError?.category) ?? categoryOf(first?.category);
  const statusCode = Number(requestError?.statusCode);
  const codeOf = (d: any) => (typeof d?.code === "string" && /^[a-z0-9]+(?:[-:_][a-z0-9]+)*$/.test(d.code) ? d.code : null);
  const reason = found.reason
    ?? (unanswered === "lost" ? "compile-response-lost" : codeOf(first));
  const recovery = found.recovery && found.recovery.action !== "retry-same-key" ? found.recovery : NO_RECOVERY;
  const retryable = unanswered === "lost"
    || category === "unavailable"
    || found.recovery?.action === "retry-same-key"
    || statusCode === 503 || statusCode === 502 || statusCode === 0 || vr?.unavailable === true;
  const message = String(blocking[0]?.message ?? requestError?.message ?? first?.message ?? "The program couldn't be checked.").slice(0, 1000);
  return { code: reason ?? (origin === "compiler-output" ? "compiler-output-invalid" : "verification-failed"), retryable, message, recovery };
}
