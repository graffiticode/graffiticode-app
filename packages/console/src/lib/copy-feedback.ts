// What the Copy menu says when a copy fails. A survey response's refusal (its GraphQL error
// carries `extensions.conflictReason`, a respondent-session reason) is shown as the server wrote
// it, without the "Failed to create item:" prefix: it says why and what to do. Anything else is
// shown as a generic message, never the raw error text.

export const COPY_FAILED = "This item couldn't be copied. Reload the list and try again.";

const PREFIX = /^Failed to create item:\s*/;

export function copyFailureMessage(error: unknown): string {
  const first = (error as any)?.response?.errors?.[0];
  const reason = first?.extensions?.conflictReason;
  if (typeof reason === "string" && reason.startsWith("respondent-") && typeof first?.message === "string") {
    const message = first.message.replace(PREFIX, "").trim();
    if (message) return message;
  }
  return COPY_FAILED;
}

// A fixed, loggable code for a failed copy: a survey response's refusal reason, or "failed". Never
// the error's message, request or response, which may hold the item's content.
export function copyFailureReason(error: unknown): string {
  const reason = (error as any)?.response?.errors?.[0]?.extensions?.conflictReason;
  return typeof reason === "string" && /^respondent-[a-z-]+$/.test(reason) ? reason : "failed";
}
