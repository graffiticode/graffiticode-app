// A tool error that keeps the structured fields a core or GraphQL error
// carried (error handling proposal, step 3c): its code, the public fields
// (version, category, recovery, a registered reason) and, for a conflict, its
// own reason. Built only from an error's `extensions`, checked field by field
// (@graffiticode-app/core/lib/public-error), so nothing else reaches a tool
// result. The message is the one the tool has always reported.
import { categoryOf, isReason, recoveryOf, PUBLIC_ERROR_VERSION, type Recovery } from "@graffiticode-app/core/lib/public-error";

export type PublicToolError = {
  version: number;
  code?: string;
  reason?: string;
  category: string;
  recovery: Recovery;
  conflictReason?: string;
};

// The structured fields of an error's extensions, or null when it has none
// (an error from before 3a, a resolver's own plain error, an upstream body).
export function publicErrorOf(extensions: unknown): PublicToolError | null {
  if (!extensions || typeof extensions !== "object") return null;
  const e = extensions as Record<string, unknown>;
  const category = categoryOf(e.category);
  const recovery = recoveryOf(e.recovery);
  if (e.version !== PUBLIC_ERROR_VERSION || !category || !recovery) return null;
  const token = (v: unknown) => (typeof v === "string" && /^[a-z0-9_:-]{1,64}$/.test(v) ? v : undefined);
  const code = token(e.code);
  const conflictReason = token(e.conflictReason);
  return {
    version: PUBLIC_ERROR_VERSION,
    ...(code ? { code } : {}),
    ...(isReason(e.reason) ? { reason: e.reason } : {}),
    category,
    recovery,
    ...(conflictReason ? { conflictReason } : {}),
  };
}

export class StructuredToolError extends Error {
  readonly publicError: PublicToolError;
  constructor(message: string, publicError: PublicToolError) {
    super(message);
    this.name = "StructuredToolError";
    this.publicError = publicError;
  }
}

// What may be done next, for a model reading the tool result.
const NEXT: Record<string, string> = {
  "retry-same-key": "send the same request again",
  "read-existing": "read the item again (get_item) before deciding anything",
  "reauthenticate": "the user needs to sign in again",
  "change-connection": "the user needs to reconnect or choose another connection",
  "edit-source": "the request needs changing",
  "supply-input": "input is missing",
  "reconcile": "check what was written before trying again",
  "repair": "the failed parts may be repaired",
  "none": "don't retry automatically; tell the user what happened",
};

// The line appended after the tool's existing error text: the reason (a
// conflict's own, else a registered one, else the code) and the next action.
export function structuredErrorLine(error: PublicToolError): string {
  const why = error.conflictReason ?? error.reason ?? error.code ?? error.category;
  return `Reason: ${why} (${error.category}). Next: ${NEXT[error.recovery.action] ?? NEXT.none}.`;
}

// The tool result for a structured error (server.ts): the existing text,
// `Error: <message>`, then the reason and next action; the fields themselves
// in `_meta["graffiticode/error"]`.
export function structuredErrorResult(error: StructuredToolError, message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}\n\n${structuredErrorLine(error.publicError)}` }],
    isError: true as const,
    _meta: { "graffiticode/error": error.publicError },
  };
}
