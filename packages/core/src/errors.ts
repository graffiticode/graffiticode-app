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

// The account is on Tin: it can view, rename, mark and publish items, not
// author them. Raised by assertCanAuthor (access.ts) and passed through
// unchanged by every catch on the way out, so each transport reports
// `plan_free` (GraphQL extensions, OpenAPI 403, MCP refusal).
export type AuthorOp = "create" | "copy" | "generate" | "edit" | "restore" | "share" | "recompile" | "post_task" | "connection_write" | "claim";
const AUTHOR_OP_TEXT: Record<AuthorOp, string> = {
  create: "create items",
  copy: "copy items",
  generate: "generate or revise items",
  edit: "edit items",
  restore: "restore item versions",
  share: "share items",
  recompile: "recompile items",
  post_task: "edit items",
  connection_write: "write items through a connection",
  claim: "save items from an anonymous session",
};
export const BILLING_URL = "https://console.graffiticode.org/billing";

/**
 * A claim whose newly billable items don't fit the account's remaining
 * allowance (its included items, plus its overage cap when metered). The whole
 * claim is refused and nothing is copied, so the session stays claimable.
 */
export class ClaimAllowanceError extends Error {
  readonly code: "plan_item_limit" | "overage_cap";
  readonly billingUrl = BILLING_URL;
  readonly extensions: Record<string, unknown>;
  constructor(wall: "plan_item_limit" | "overage_cap", needed: number, remaining: number) {
    const left = remaining === 1 ? "1 item" : `${remaining} items`;
    const asked = needed === 1 ? "1 item" : `${needed} items`;
    super(wall === "overage_cap"
      ? `Saving these would take ${asked}, but your spend cap leaves room for ${left} this period. Nothing was saved. Raise or remove your cap at ${BILLING_URL}, then open the link again.`
      : `Saving these would take ${asked}, but your plan has ${left} left this period. Nothing was saved. Upgrade or add pay-as-you-go at ${BILLING_URL}, then open the link again.`);
    this.name = "ClaimAllowanceError";
    this.code = wall;
    this.extensions = { ...errorExtensions({ code: wall, category: "permission" }), needed, remaining, billingUrl: BILLING_URL };
  }
}
export class ReadOnlyAccountError extends Error {
  readonly code = "plan_free";
  readonly status = 403;
  readonly op: AuthorOp;
  readonly reason: string;
  readonly billingUrl = BILLING_URL;
  readonly extensions: Record<string, unknown>;
  constructor(op: AuthorOp, accessReason: string) {
    super(`Your account is on the Tin plan, which can view, rename, mark and publish items. Subscribe at ${BILLING_URL} to ${AUTHOR_OP_TEXT[op]}.`);
    this.name = "ReadOnlyAccountError";
    this.op = op;
    this.reason = accessReason;
    this.extensions = {
      ...errorExtensions({ code: "plan_free", reason: accessReason.replace(/_/g, "-"), category: "permission" }),
      op,
      billingUrl: BILLING_URL,
    };
  }
}

/** True for the errors a catch must rethrow as they are. */
export function isAccessRefusal(err: unknown): boolean {
  const code = (err as any)?.code;
  return code === "plan_free" || code === "access_unverified";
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
  readonly reason: string | null;
  readonly extensions: Record<string, unknown>;
  // `reason` (optional, hyphenated): which input was refused, e.g. "unknown-version".
  constructor(message: string, reason: string | null = null) {
    super(message);
    this.name = "InvalidInputError";
    this.reason = reason;
    this.extensions = errorExtensions({ code: "invalid_input", reason, category: "malformed" });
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
// (2b). Without a recovery from Policy, what the caller may do follows from
// what may have happened and what the request was (review of app#161):
// - never sent: the same request may be sent again;
// - refused (4xx): nothing was done; sign in again after a 401, wait and
//   retry after a 429, otherwise it's final;
// - unknown (a 5xx, an unreadable answer): a read may be retried, but a write
//   may have been made, and repeating it could make it twice (creating a
//   connection takes no idempotency key), so look at the current state first.
// A category alone never grants a retry.
export type ConnectionRequestKind = "read" | "write";
export class ConnectionRefusedError extends Error {
  readonly code = "connection_refused";
  readonly reason: string | null;
  readonly extensions: Record<string, unknown>;
  constructor(message: string, refusal: { status: number; reason?: string | null; category?: unknown; recovery?: unknown; outcome?: "not-sent" | "refused" | "unknown" }, kind: ConnectionRequestKind) {
    super(message);
    this.name = "ConnectionRefusedError";
    const category = categoryOf(refusal.category) ?? categoryForStatus(refusal.status);
    const outcome = refusal.outcome ?? "unknown";
    const retry: Recovery = { action: "retry-same-key", operation: null };
    const fallback: Recovery =
      outcome === "not-sent" ? retry
        : outcome === "refused" ? (refusal.status === 401 ? { action: "reauthenticate", operation: null } : refusal.status === 429 ? retry : NO_RECOVERY)
          : kind === "read" ? retry : { action: "read-existing", operation: null };
    this.reason = isReason(refusal.reason) ? refusal.reason : null;
    this.extensions = errorExtensions({ code: "connection_refused", reason: this.reason, category, recovery: recoveryOf(refusal.recovery) ?? fallback });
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
