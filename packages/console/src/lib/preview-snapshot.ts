// The preview's State inspector (console Model · State · Spec plan, PR A1).
//
// State shows what the form in the preview reports about itself, and only
// that. Under protocol v1 (today's View) the form posts `data-updated` with
// its live data, starting with an empty `{}` before its load, and
// `data-expired`; it reports neither load success nor failure. So this store
// claims no status the bridge can't vouch for: "no data reported yet", or
// "the latest data the form reported", and whether that presentation expired.
//
// Identity. A snapshot belongs to one preview context: the item, its task, the
// language, the connection, the viewer, and the run. A change to any of them
// mounts a new iframe (gallery keys the form by the context), so a message
// from the old document fails the source check, and a late event for an old
// context is discarded here by its key.

export type PreviewContext = {
  itemId: string;
  taskId: string;
  lang: string;
  connectionId: string | null;
  // The signed-in viewer: copies of an item, or two accounts, can share a task.
  audience: string | null;
  // ITEM_RUN_EVENT: a deliberate re-run of the same item.
  previewRun: number;
};

export const previewContextKey = (c: PreviewContext): string =>
  JSON.stringify(["v1", c.itemId, c.taskId, c.lang, c.connectionId ?? null, c.audience ?? null, c.previewRun]);

// The origin the form's messages must come from: the language host GET /form
// redirects to, named by GET /form/origin. Until it is known, nothing is
// inspected; when it can't be known, nothing ever is for that iframe.
export type FormOrigin =
  | { status: "pending" }
  | { status: "verified"; origin: string }
  | { status: "failed"; reason: string };

export type SnapshotState = {
  contextKey: string;
  origin: FormOrigin;
  // The latest data-updated payload, as reported. `seq` counts reports in
  // this context, so a viewer can tell the snapshot moved.
  reported: { data: unknown; seq: number; receivedAt: number } | null;
  // data-expired's refreshAt: the presentation's deadline passed.
  expiredAt: string | null;
};

export const initialSnapshot = (contextKey: string): SnapshotState => ({
  contextKey,
  origin: { status: "pending" },
  reported: null,
  expiredAt: null,
});

export type SnapshotEvent =
  | { type: "context"; contextKey: string }
  | { type: "origin"; contextKey: string; origin: FormOrigin }
  | { type: "message"; contextKey: string; message: unknown; receivedAt: number };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function reduceSnapshot(state: SnapshotState, event: SnapshotEvent): SnapshotState {
  if (event.type === "context") {
    return event.contextKey === state.contextKey ? state : initialSnapshot(event.contextKey);
  }
  // A late event for a context that is no longer shown.
  if (event.contextKey !== state.contextKey) return state;
  if (event.type === "origin") {
    return { ...state, origin: event.origin };
  }
  // Messages count only once the origin they were checked against is known.
  if (state.origin.status !== "verified") return state;
  const message = event.message;
  if (!isObject(message)) return state;
  if (message.type === "data-updated") {
    if (!("data" in message)) return state;
    const seq = (state.reported?.seq ?? 0) + 1;
    return { ...state, reported: { data: message.data, seq, receivedAt: event.receivedAt } };
  }
  if (message.type === "data-expired") {
    const refreshAt = typeof message.refreshAt === "string" ? message.refreshAt : new Date(event.receivedAt).toISOString();
    return { ...state, expiredAt: refreshAt };
  }
  return state;
}

// Whether a window message may be inspected: it must come from this preview's
// own iframe window AND from the verified form origin. Neither alone is
// enough: another frame of the same language host shares the origin, and a
// navigated iframe keeps its window.
export function isInspectableMessage(
  event: { source: unknown; origin: string },
  expected: { source: unknown; origin: FormOrigin },
): boolean {
  if (expected.origin.status !== "verified") return false;
  if (!expected.source || event.source !== expected.source) return false;
  return event.origin === expected.origin.origin;
}

export type SnapshotView =
  | { status: "verifying" }
  | { status: "unverified"; reason: string }
  | { status: "waiting"; expiredAt: string | null }
  | { status: "reported"; data: unknown; seq: number; receivedAt: number; expiredAt: string | null };

export function viewOfSnapshot(state: SnapshotState): SnapshotView {
  if (state.origin.status === "pending") return { status: "verifying" };
  if (state.origin.status === "failed") return { status: "unverified", reason: state.origin.reason };
  if (!state.reported) return { status: "waiting", expiredAt: state.expiredAt };
  return { status: "reported", ...state.reported, expiredAt: state.expiredAt };
}

// The console forwards form edits for compilation only to a window that asked
// for them (an opener, or an editor host): elsewhere the result was always
// discarded. Inspection never compiles.
export const shouldCompileFormData = ({
  hasTargetWindow,
  editorOrigin,
  formData,
}: {
  hasTargetWindow: boolean;
  editorOrigin: string | null | undefined;
  formData: unknown;
}): boolean =>
  hasTargetWindow && !!editorOrigin && isObject(formData) && Object.keys(formData).length > 0;
