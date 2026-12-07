import { useEffect, useMemo, useRef } from "react";
import { shouldCompileFormData } from "../lib/preview-snapshot";

// Form edits, compiled, forwarded to a window that asked for them (an opener
// or an editor host).
//
// An edit belongs to the preview INSTANCE it came from, not merely its
// context: returning to an item (A → B → A) is a new instance, so an edit
// retained from the earlier visit is never replayed, and a compile still
// pending from it is never posted. An edit is compiled only while its
// instance is shown, and its result posted only if that instance still is
// and the forwarder is still mounted.
export type FormEntry = { instance: string; data: unknown };
export type ForwardTarget = { window: unknown; origin: string | null | undefined };

let nextInstance = 0;

// A new preview instance for every change of context, including a return to
// one shown before.
export function usePreviewInstance(contextKey: string): string {
  return useMemo(() => `${++nextInstance}:${contextKey}`, [contextKey]);
}

export function useFormForwarding({
  instance,
  entry,
  enabled,
  getTarget,
  compile,
  post,
}: {
  instance: string;
  entry: FormEntry | null;
  // A signed-in user and a task to compile.
  enabled: boolean;
  getTarget: () => ForwardTarget;
  // Bound, by the caller, to the task and user of this render's instance.
  compile: (data: unknown) => Promise<unknown>;
  post: (target: ForwardTarget, compiled: unknown) => void;
}) {
  // The instance shown now; null once unmounted.
  const shown = useRef<string | null>(instance);
  shown.current = instance;
  useEffect(() => () => { shown.current = null; }, []);
  const fns = useRef({ getTarget, compile, post });
  fns.current = { getTarget, compile, post };
  useEffect(() => {
    if (!enabled || !entry || entry.instance !== instance) return;
    const { getTarget, compile, post } = fns.current;
    const target = getTarget();
    if (!shouldCompileFormData({ hasTargetWindow: !!target.window, editorOrigin: target.origin, formData: entry.data })) return;
    compile(entry.data).then(
      (compiled) => {
        if (shown.current !== instance) return;
        post(target, compiled);
      },
      (err) => console.error("Failed to compile form data:", err),
    );
  }, [instance, entry, enabled]);
}
