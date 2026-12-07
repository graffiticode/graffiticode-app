// Where the editor's compile diagnostics (the Code tab's marks and banner)
// come from (plan PR C, step 5). From the model inspection when the stage has
// one; when its language has no model to inspect, from the item's /data, for
// the marks only (that data is never shown as the model).
import { diagnosticsOf, type Diagnostic } from "@graffiticode-app/core/lib/compile-problems";
import type { ModelChange } from "../components/ModelPanel";

export const USAGE_LIMIT_DIAGNOSTIC: Diagnostic = {
  message: "Item limit reached. Add a payment method, raise your spend cap, or upgrade your plan on the Billing page to continue.",
  from: -1,
  to: -1,
};

// The diagnostics for `taskId`: a list, null for none, or undefined while
// nothing about this chain has arrived yet (the editor keeps what it has).
export function editorCompileErrors({ taskId, inspection, fallbackData }: {
  taskId: string | null | undefined;
  inspection: ModelChange | null;
  fallbackData: unknown;
}): Diagnostic[] | null | undefined {
  if (!taskId || !inspection || inspection.identity.taskId !== taskId) return undefined;
  if (inspection.identity.available) return inspection.diagnostics.length > 0 ? inspection.diagnostics : null;
  if (fallbackData === undefined) return undefined;
  const data = fallbackData as { errors?: unknown; usageLimitReached?: unknown } | null;
  const errors = diagnosticsOf(data?.errors);
  if (errors.length > 0) return errors;
  if (data?.usageLimitReached) return [USAGE_LIMIT_DIAGNOSTIC];
  return null;
}
