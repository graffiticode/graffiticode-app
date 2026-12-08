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

// The inspection the editor may use: one read for this chain AND this
// signed-in audience, else none. The editor keeps the last inspection in its
// own state, which dropping a user's SWR entries doesn't touch, so every use
// of it (the Code marks, Copy All) checks both.
//
// `audience` is the user the EDITOR has rendered (React's auth state), not
// Firebase's `currentUser`. Firebase changes first; until the editor commits
// a render for the new user it is still the previous user's editor, showing
// that user's model, and Copy All copies what is on screen. The boundary is
// that commit: from the first render for the new audience, nothing of the
// previous user's inspection is used.
export const inspectionFor = ({ inspection, taskId, audience }: {
  inspection: ModelChange | null;
  taskId: string | null | undefined;
  audience: string | null | undefined;
}): ModelChange | null =>
  inspection && taskId && audience && inspection.identity.taskId === taskId && inspection.identity.audience === audience ? inspection : null;

// What Copy All copies: the Spec tab's raw markdown, or the Model tab's model
// as JSON (only an inspection that passed inspectionFor). "" for nothing.
export const copyTextFor = ({ tab, specText, inspection }: { tab: string; specText: string; inspection: ModelChange | null }): string => {
  if (tab === "Spec") return specText || "";
  if (tab === "Model" && inspection && inspection.model !== null && inspection.model !== undefined) return JSON.stringify(inspection.model, null, 2);
  return "";
};

// The diagnostics for `taskId` as `audience` reads it: a list, null for
// none, or undefined while nothing about it has arrived yet (the editor keeps
// what it has).
export function editorCompileErrors({ taskId, audience, inspection, fallbackData }: {
  taskId: string | null | undefined;
  audience: string | null | undefined;
  inspection: ModelChange | null;
  fallbackData: unknown;
}): Diagnostic[] | null | undefined {
  inspection = inspectionFor({ inspection, taskId, audience });
  if (!inspection) return undefined;
  if (inspection.identity.available) return inspection.diagnostics.length > 0 ? inspection.diagnostics : null;
  if (fallbackData === undefined) return undefined;
  const data = fallbackData as { errors?: unknown; usageLimitReached?: unknown } | null;
  const errors = diagnosticsOf(data?.errors);
  if (errors.length > 0) return errors;
  if (data?.usageLimitReached) return [USAGE_LIMIT_DIAGNOSTIC];
  return null;
}
