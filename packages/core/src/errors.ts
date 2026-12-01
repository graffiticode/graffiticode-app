// Typed errors raised by core operations. Each adapter (GraphQL today; MCP and
// REST later) decides how they reach its callers, so core never encodes a wire
// format. The messages are the ones the console has always shown.
//
// Each carries `extensions` (error handling proposal, 3a): its `code`, and the
// public fields beside it (lib/public-error.ts errorExtensions). graphql-js
// copies an error's own extensions into the response, so a GraphQL caller
// gets them where it got none before; nothing else about the error changes.
import { NO_RECOVERY, categoryForStatus, categoryOf, errorExtensions, isReason, recoveryOf, type Recovery } from "./lib/public-error.js";

export class ForbiddenError extends Error {
  readonly code = "forbidden";
  readonly extensions = errorExtensions({ code: "forbidden", category: "permission" });
  constructor(message: string) {
    super(message);
    this.name = "ForbiddenError";
  }
}

export class NotFoundError extends Error {
  readonly code = "not_found";
  readonly extensions = errorExtensions({ code: "not_found", category: "malformed" });
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

// Free-plan (anonymous) principals may not use full-account features. Each
// operation that needs a full account calls this first, so a transport can't
// reach the operation without the check.
export function requireFullAccount(auth: { freePlan?: boolean } | null | undefined, feature: "connections" | "sharing" | "history") {
  if (!auth?.freePlan) return;
  const message = {
    connections: "Connections require a full account.",
    sharing: "Sharing requires a full account.",
    history: "Version history requires a full account.",
  }[feature];
  throw new ForbiddenError(message);
}

// The item can't take this change right now. `reason` is stable and safe to
// show: "generation_in_progress" while a generation job owns the item.
export class ConflictError extends Error {
  readonly code = "conflict";
  readonly reason: string;
  readonly extensions: Record<string, unknown>;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "ConflictError";
    this.reason = reason;
    // The item's state changes back (a generation finishes): read it again.
    this.extensions = { ...errorExtensions({ code: "conflict", category: "conflict", recovery: { action: "read-existing", operation: null } }), conflictReason: reason };
  }
}

// Error handling, follow-up app#146: the console's own early rejections, with
// the same extensions as the errors above. Their messages are the ones the
// console has always shown.

// A request whose arguments can't be used as given (a malformed account ID,
// no function chosen). Resending it unchanged fails the same way.
export class InvalidInputError extends Error {
  readonly code = "invalid_input";
  readonly extensions = errorExtensions({ code: "invalid_input", category: "malformed" });
  constructor(message: string) {
    super(message);
    this.name = "InvalidInputError";
  }
}

// A request with no credentials where one is required: sign in, then retry.
export class AuthenticationError extends Error {
  readonly code = "unauthenticated";
  readonly extensions = errorExtensions({ code: "unauthenticated", category: "authentication", recovery: { action: "reauthenticate", operation: null } });
  constructor(message: string) {
    super(message);
    this.name = "AuthenticationError";
  }
}

// Policy refused or couldn't answer a connection request. The message is the
// console's; the reason, category and recovery are Policy's when it sent them
// (2b), else from its status: an outage may be retried, an expired session
// needs a new sign-in, anything else is final.
export class ConnectionRefusedError extends Error {
  readonly code = "connection_refused";
  readonly reason: string | null;
  readonly extensions: Record<string, unknown>;
  constructor(message: string, refusal: { status: number; reason?: string | null; category?: unknown; recovery?: unknown }) {
    super(message);
    this.name = "ConnectionRefusedError";
    const category = categoryOf(refusal.category) ?? categoryForStatus(refusal.status);
    const recovery = recoveryOf(refusal.recovery)
      ?? (category === "unavailable" ? { action: "retry-same-key", operation: null }
        : category === "authentication" ? { action: "reauthenticate", operation: null }
          : NO_RECOVERY);
    this.reason = isReason(refusal.reason) ? refusal.reason : null;
    this.extensions = errorExtensions({ code: "connection_refused", reason: this.reason, category, recovery: recovery as Recovery });
  }
}

// A service this request needs didn't answer, or isn't set up here. Retry is
// offered only where trying again can help (`retry`); a missing setup is
// final until the server is configured.
export class UnavailableError extends Error {
  readonly code = "unavailable";
  readonly extensions: Record<string, unknown>;
  constructor(message: string, { retry }: { retry: boolean }) {
    super(message);
    this.name = "UnavailableError";
    this.extensions = errorExtensions({ code: "unavailable", category: "unavailable", recovery: retry ? { action: "retry-same-key", operation: null } : NO_RECOVERY });
  }
}
