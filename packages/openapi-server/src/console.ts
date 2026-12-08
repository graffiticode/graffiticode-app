// The console's GraphQL endpoint, for the one item operation that runs there:
// get_spec calls a model, and model calls run only in the console, beside the
// generator and the key (as for MCP in core mode).
import { installationHosts } from "@graffiticode-app/core/profile/runtime";
import { ApiProblem } from "./problems.js";
import { structuredOf } from "./errors.js";
import { statusFor } from "@graffiticode-app/core/lib/failure-table";

const consoleApi = () => installationHosts().consoleApi;

const GET_SPEC = `query GetSpec($id: String!) { spec(id: $id) { spec lang itemId coverage { checked missing } } }`;

export async function consoleSpec(id: string, forward: Record<string, string>) {
  let res: Response;
  try {
    res = await fetch(consoleApi(), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...forward },
      body: JSON.stringify({ query: GET_SPEC, variables: { id } }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    throw new ApiProblem(503, "unavailable", "Temporarily unavailable", { detail: "The spec service didn't answer. Try again.", headers: { "Retry-After": "30" } });
  }
  const body: any = await res.json().catch(() => null);
  const error = body?.errors?.[0];
  if (error || !body?.data?.spec) {
    const message = String(error?.message ?? `status ${res.status}`);
    // Mapped from the error's typed extensions (core spec.ts and
    // spec-generation-service.ts), never from its message. Each problem keeps
    // the status, code, title and detail it has always had, and adds the
    // public category and recovery.
    const typed = structuredOf(error);
    const fields = typed ? { category: typed.category, recovery: typed.recovery } : {};
    if (typed?.code === "not_found") throw new ApiProblem(404, "not_found", "Not found", { detail: `Item ${id} not found.`, ...fields });
    if (typed?.code === "conflict") throw new ApiProblem(409, "not_ready", "Not ready", { detail: "The item has no content yet.", ...fields });
    // The item's own program doesn't compile: asking again fails the same way.
    if (typed?.code === "spec_compile_failed") throw new ApiProblem(409, "spec_compile_failed", "Conflict", { detail: message, ...fields });
    // The item's language has no model to write a spec from (a compile-only
    // language): not temporary, so no Retry-After.
    if (typed?.code === "spec_unavailable") throw new ApiProblem(409, "spec_unavailable", "Conflict", { detail: message, ...fields });
    // The model read was refused (a 401 bad-token, a 403): the api's own
    // reason and status, as fromCoreError maps any refusal. An unanswered
    // read arrives as typed unavailable, below.
    if (typed?.code === "data_request_failed" && typed.category !== "unavailable") {
      throw new ApiProblem(statusFor(typed.reason, typed.category), "data_request_failed", "Request refused", { detail: message, ...(typed.reason ? { reason: typed.reason } : {}), ...fields });
    }
    // Anything else, typed unavailable or untyped (a model or transport
    // failure), is temporary.
    throw new ApiProblem(503, "unavailable", "Temporarily unavailable", { detail: `The spec couldn't be made: ${message}`, headers: { "Retry-After": "30" }, ...fields });
  }
  return body.data.spec as { spec: string; lang: string; itemId: string; coverage: { checked: number; missing: string[] } };
}
