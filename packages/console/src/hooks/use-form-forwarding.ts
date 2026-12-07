import { useEffect, useRef } from "react";
import { shouldCompileFormData } from "../lib/preview-snapshot";

// Form edits, compiled, forwarded to a window that asked for them (an opener
// or an editor host). An edit belongs to the preview context it came from: it
// is compiled only while that context is shown (never against another item's
// task), and its result is posted only if that context is still shown.
export type FormEntry = { contextKey: string; data: unknown };
export type ForwardTarget = { window: unknown; origin: string | null | undefined };

export function useFormForwarding({
  contextKey,
  entry,
  enabled,
  getTarget,
  compile,
  post,
}: {
  contextKey: string;
  entry: FormEntry | null;
  // A signed-in user and a task to compile.
  enabled: boolean;
  getTarget: () => ForwardTarget;
  // Bound, by the caller, to the task and user of this render's context.
  compile: (data: unknown) => Promise<unknown>;
  post: (target: ForwardTarget, compiled: unknown) => void;
}) {
  const latestKey = useRef(contextKey);
  latestKey.current = contextKey;
  const fns = useRef({ getTarget, compile, post });
  fns.current = { getTarget, compile, post };
  useEffect(() => {
    if (!enabled || !entry || entry.contextKey !== contextKey) return;
    const { getTarget, compile, post } = fns.current;
    const target = getTarget();
    if (!shouldCompileFormData({ hasTargetWindow: !!target.window, editorOrigin: target.origin, formData: entry.data })) return;
    compile(entry.data).then(
      (compiled) => {
        if (latestKey.current !== contextKey) return;
        post(target, compiled);
      },
      (err) => console.error("Failed to compile form data:", err),
    );
  }, [contextKey, entry, enabled]);
}
