// Typed errors raised by core operations. Each adapter (GraphQL today; MCP and
// REST later) decides how they reach its callers, so core never encodes a wire
// format. The messages are the ones the console has always shown.
//
// Each carries `extensions` (error handling proposal, 3a): its `code`, and the
// public fields beside it (lib/public-error.ts errorExtensions). graphql-js
// copies an error's own extensions into the response, so a GraphQL caller
// gets them where it got none before; nothing else about the error changes.
import { errorExtensions } from "./lib/public-error.js";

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
