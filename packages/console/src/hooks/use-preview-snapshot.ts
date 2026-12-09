import { useCallback, useMemo, useReducer, useRef } from "react";
import { initialSnapshot, reduceSnapshot, type FormOrigin, type SnapshotEvent, type SnapshotState } from "../lib/preview-snapshot";

// Owned by Gallery: the State tab's snapshot for the preview context shown.
//
// The current context is known from this render on, before any child effect
// runs (a returning context's cached origin is reported by the child in its
// first effect). An event is accepted only for the current context, and the
// first one for a context starts that context's snapshot afresh; an event for
// a context no longer shown is dropped.
export type PreviewInspection = {
  contextKey: string;
  onOrigin: (contextKey: string, origin: FormOrigin) => void;
  onMessage: (contextKey: string, message: unknown, frameId?: number) => void;
  // A new form document (an iframe mounted or reloaded) in this context.
  onFrame: (contextKey: string, frameId: number) => void;
};

const reduceForContext = (state: SnapshotState, event: Exclude<SnapshotEvent, { type: "context" }>): SnapshotState =>
  reduceSnapshot(event.contextKey === state.contextKey ? state : initialSnapshot(event.contextKey), event);

export function usePreviewSnapshot(contextKey: string): { snapshot: SnapshotState; inspection: PreviewInspection } {
  const [state, dispatch] = useReducer(reduceForContext, contextKey, initialSnapshot);
  const currentKey = useRef(contextKey);
  currentKey.current = contextKey;
  const onOrigin = useCallback((key: string, origin: FormOrigin) => {
    if (key === currentKey.current) dispatch({ type: "origin", contextKey: key, origin });
  }, []);
  const onMessage = useCallback((key: string, message: unknown, frameId?: number) => {
    if (key === currentKey.current) dispatch({ type: "message", contextKey: key, message, receivedAt: Date.now(), frameId });
  }, []);
  const onFrame = useCallback((key: string, frameId: number) => {
    if (key === currentKey.current) dispatch({ type: "frame", contextKey: key, frameId });
  }, []);
  const inspection = useMemo(() => ({ contextKey, onOrigin, onMessage, onFrame }), [contextKey, onOrigin, onMessage, onFrame]);
  // A context with no event yet shows its initial state, never the previous one's.
  const snapshot = state.contextKey === contextKey ? state : initialSnapshot(contextKey);
  return { snapshot, inspection };
}
