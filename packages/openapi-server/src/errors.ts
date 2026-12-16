// Core's typed errors, as problems. Each keeps the code core gives it.
import { ApiProblem } from "./problems.js";
import { categoryOf, isReason, PUBLIC_ERROR_VERSION, recoveryOf } from "@graffiticode-app/core/lib/public-error";
import { statusFor } from "@graffiticode-app/core/lib/failure-table";

// A typed core error's structured extensions (error handling 3a/3c), checked:
// its code, category and recovery, and a conflict's own reason. Its HTTP status
// is the shared table's (step 4d): the api reason's own when it has one (e.g.
// rate-limited 429), else its category's.
export const structuredOf = (e: any) => {
  const ext = e?.extensions;
  if (!ext || typeof ext !== "object" || ext.version !== PUBLIC_ERROR_VERSION) return null;
  const category = categoryOf(ext.category);
  const recovery = recoveryOf(ext.recovery);
  if (!category || !recovery || typeof ext.code !== "string") return null;
  return {
    code: ext.code as string,
    category,
    recovery,
    // The api's reason, validated, when it sent one (review of #162).
    reason: isReason(ext.reason) ? ext.reason as string : null,
    conflictReason: typeof ext.conflictReason === "string" ? ext.conflictReason as string : null,
  };
};

export function fromCoreError(err: any): ApiProblem {
  if (err instanceof ApiProblem) return err;
  // createItem wraps a refusal ("Failed to create item: …") with its cause.
  const e = err?.cause && !err?.extensions && !err?.reason ? err.cause : err;
  // Error handling 3c: a typed core error is mapped from its extensions, not
  // its name or message. The problem keeps every field it has always had
  // (status, code, title, detail, Retry-After) and adds `category` and
  // `recovery`. A free-plan refusal keeps its own branch below (its status
  // and payload are its own).
  // Free plan: a signed-in account without a paid subscription can't author.
  if (e?.code === "plan_free") {
    return new ApiProblem(403, "plan_free", "Subscription required", {
      detail: e.message,
      category: "permission",
      recovery: { action: "none", operation: null },
      ...(e.reason ? { reason: String(e.reason).replace(/_/g, "-") } : {}),
      billing_url: e.billingUrl,
    } as any);
  }
  if (e?.code === "access_unverified") {
    return new ApiProblem(503, "access_unverified", "Plan check unavailable", {
      detail: e.message,
      category: "unavailable",
      recovery: { action: "retry-same-key", operation: null },
      headers: { "Retry-After": "5" },
    } as any);
  }
  const structured = structuredOf(e);
  if (structured && !structured.code.startsWith("free_plan_")) {
    const { code, category, recovery, reason: apiReason, conflictReason } = structured;
    const publicFields = { ...(apiReason ? { reason: apiReason } : {}), category, recovery };
    if (code === "conflict") {
      const reason = conflictReason ?? e.reason ?? "conflict";
      return new ApiProblem(409, reason, "Conflict", {
        detail: e.message,
        ...publicFields,
        ...(reason === "generation_in_progress" ? { headers: { "Retry-After": "5" } } : {}),
      });
    }
    if (code === "not_found") return new ApiProblem(404, "not_found", "Not found", { detail: e.message, ...publicFields });
    if (code === "forbidden") return new ApiProblem(403, "forbidden", "Forbidden", { detail: e.message, ...publicFields });
    return new ApiProblem(statusFor(apiReason, category), code, "Request refused", { detail: e.message, ...publicFields });
  }
  // Without extensions (an error from before 3a, or a plain one): by name,
  // as before.
  if (e?.name === "ConflictError" || (e?.code === "conflict" && e?.reason)) {
    return new ApiProblem(409, e.reason, "Conflict", {
      detail: e.message,
      ...(e.reason === "generation_in_progress" ? { headers: { "Retry-After": "5" } } : {}),
    });
  }
  if (e?.name === "NotFoundError") return new ApiProblem(404, "not_found", "Not found", { detail: e.message });
  if (e?.name === "ForbiddenError") return new ApiProblem(403, "forbidden", "Forbidden", { detail: e.message });
  if (e?.extensions?.code && e?.status) {
    // FreePlanError: its code, status and payload (upgrade_url, limits, …).
    const { message, error: _error, code: _code, status: _status, ...payload } = e.extensions;
    const status = e.code === "free_plan_item_expired" ? 410 : e.status;
    return new ApiProblem(status, e.code, "Limit reached", {
      detail: message ?? e.message,
      ...payload,
      ...(status === 429 && payload.retryAfter ? { headers: { "Retry-After": String(payload.retryAfter) } } : {}),
    });
  }
  if (/scope|not English|OUT_OF_SCOPE/i.test(String(e?.message))) {
    return new ApiProblem(422, "request_refused", "The request can't be made in this language", { detail: String(e.message) });
  }
  console.error("[openapi] core error", err);
  return new ApiProblem(500, "internal", "Internal error", { detail: "Something went wrong on our side." });
}
