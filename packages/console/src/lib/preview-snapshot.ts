// The preview's State inspector (console Model · State · Spec plan, PR A1).
//
// State shows what the form in the preview reports about itself, and only
// that. Under protocol v1 (today's View) the form posts `data-updated` with
// its live data, starting with an empty `{}` before its load, and
// `data-expired`; it reports neither load success nor failure. So this store
// claims no status the bridge can't vouch for: "no data reported yet", or
// "the latest data the form reported", and whether that presentation expired.
//
// Protocol v2 (PR A3; the View in graffiticode#559). A form that posts `v: 2`
// also reports its load phase (`view-status`) and the outcome of the compile
// for each edit (`update-result`), so State can say more: loading, loaded
// (including an empty or null value), a load with blocking diagnostics, a
// failed load, an edit pending its compile, and an edit the compile rejected.
// What counts as ACCEPTED comes only from `view-status loaded` and
// `update-result accepted`, which carry the data the form committed; it is
// never inferred from `data-updated`. Acceptance means a compile accepted the
// data, not that anything was stored. A form that never posts `v: 2` keeps the
// v1 wording.
//
// Identity. A snapshot belongs to one preview context: the item, its task, the
// language, the connection, the viewer, and the run. A change to any of them
// mounts a new iframe (gallery keys the form by the context), so a message
// from the old document fails the source check, and a late event for an old
// context is discarded here by its key.
//
// Frames. Within one context the form's DOCUMENT can still be replaced: the
// iframe remounts when the console's layout changes, and a reload navigates
// the same element. Each document numbers its edits from 1 again and loads
// afresh, so what an earlier document reported must not be read as this
// one's: its accepted edit #2 would hide this document's load and every edit
// up to #2. The form host gives each document a frame id, increasing within
// the page, when the iframe mounts and when the document reports `onload`
// (the first message a View posts). A newer frame starts the snapshot afresh,
// keeping the verified origin; a message from an older frame is dropped.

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
  // Set from the first `v: 2` message in this context; null for a v1 form.
  v2: V2State | null;
  // The form document this snapshot describes; null before any is announced.
  frameId: number | null;
};

// A diagnostic as a form reports it. Only `message` is required.
export type ReportedDiagnostic = { message: string; from?: number; to?: number; severity?: string };

export type V2State = {
  phase: "loading" | "loaded" | "load-diagnostics" | "load-failed";
  // The blocking diagnostics of the initial load (`load-diagnostics`).
  loadErrors: ReportedDiagnostic[];
  // Why the load failed (`load-failed`).
  loadFailure: string | null;
  // The data the form last committed as accepted, with its edit number (0 is
  // the initial load) and any non-blocking diagnostics.
  accepted: { editSeq: number; data: unknown; errors: ReportedDiagnostic[]; receivedAt: number } | null;
  // The latest local edit the form reported (`data-updated` with source "edit").
  local: { editSeq: number; data: unknown; receivedAt: number } | null;
  // The latest edit the compile did NOT accept.
  rejected: { editSeq: number; outcome: "diagnostics"; errors: ReportedDiagnostic[] } | { editSeq: number; outcome: "failed"; reason: string } | null;
};

const initialV2 = (): V2State => ({ phase: "loading", loadErrors: [], loadFailure: null, accepted: null, local: null, rejected: null });

export const initialSnapshot = (contextKey: string): SnapshotState => ({
  contextKey,
  origin: { status: "pending" },
  reported: null,
  expiredAt: null,
  v2: null,
  frameId: null,
});

export type SnapshotEvent =
  | { type: "context"; contextKey: string }
  | { type: "origin"; contextKey: string; origin: FormOrigin }
  | { type: "frame"; contextKey: string; frameId: number }
  | { type: "message"; contextKey: string; message: unknown; receivedAt: number; frameId?: number };

// A newer document in the same context: nothing it reports continues what the
// previous one reported, so start again, keeping only the verified origin.
const startFrame = (state: SnapshotState, frameId: number): SnapshotState => ({
  ...initialSnapshot(state.contextKey),
  origin: state.origin,
  frameId,
});

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const isEditSeq = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

// Keep what a diagnostic says, and nothing a form might add.
const diagnosticsIn = (v: unknown): ReportedDiagnostic[] =>
  (Array.isArray(v) ? v : []).filter(isObject).map((d) => ({
    message: typeof d.message === "string" ? d.message : String(d.message ?? "Unknown error"),
    ...(typeof d.from === "number" ? { from: d.from } : {}),
    ...(typeof d.to === "number" ? { to: d.to } : {}),
    ...(typeof d.severity === "string" ? { severity: d.severity } : {}),
  }));

const reasonIn = (v: unknown): string => (typeof v === "string" && v ? v : "No reason given.");

// The v2 messages. Anything malformed leaves the state as it was.
function reduceV2(v2: V2State, message: Record<string, unknown>, receivedAt: number): V2State {
  if (message.type === "view-status") {
    switch (message.phase) {
      case "loading":
        return { ...v2, phase: "loading" };
      case "loaded": {
        if (!("data" in message)) return v2;
        const base = { ...v2, phase: "loaded" as const, loadErrors: [], loadFailure: null };
        // A load is edit 0; it never replaces an edit already accepted.
        if (v2.accepted && v2.accepted.editSeq > 0) return base;
        return { ...base, accepted: { editSeq: 0, data: message.data, errors: diagnosticsIn(message.errors), receivedAt } };
      }
      case "load-diagnostics":
        return { ...v2, phase: "load-diagnostics", loadErrors: diagnosticsIn(message.errors), loadFailure: null };
      case "load-failed":
        return { ...v2, phase: "load-failed", loadFailure: reasonIn(message.reason) };
      default:
        return v2;
    }
  }
  if (message.type === "update-result") {
    const editSeq = message.editSeq;
    if (!isEditSeq(editSeq)) return v2;
    if (message.outcome === "accepted") {
      if (!("data" in message)) return v2;
      // An acceptance older than the one held is stale.
      if (v2.accepted && editSeq < v2.accepted.editSeq) return v2;
      const rejected = v2.rejected && v2.rejected.editSeq > editSeq ? v2.rejected : null;
      return { ...v2, accepted: { editSeq, data: message.data, errors: diagnosticsIn(message.errors), receivedAt }, rejected };
    }
    if (message.outcome === "diagnostics" || message.outcome === "failed") {
      if ((v2.accepted && editSeq <= v2.accepted.editSeq) || (v2.rejected && editSeq < v2.rejected.editSeq)) return v2;
      const rejected =
        message.outcome === "diagnostics"
          ? { editSeq, outcome: "diagnostics" as const, errors: diagnosticsIn(message.errors) }
          : { editSeq, outcome: "failed" as const, reason: reasonIn(message.reason) };
      return { ...v2, rejected };
    }
    return v2;
  }
  if (message.type === "data-updated" && message.source === "edit" && isEditSeq(message.editSeq) && "data" in message) {
    return { ...v2, local: { editSeq: message.editSeq, data: message.data, receivedAt } };
  }
  return v2;
}

export function reduceSnapshot(state: SnapshotState, event: SnapshotEvent): SnapshotState {
  if (event.type === "context") {
    return event.contextKey === state.contextKey ? state : initialSnapshot(event.contextKey);
  }
  // A late event for a context that is no longer shown.
  if (event.contextKey !== state.contextKey) return state;
  if (event.type === "origin") {
    return { ...state, origin: event.origin };
  }
  if (event.type === "frame") {
    return state.frameId !== null && event.frameId <= state.frameId ? state : startFrame(state, event.frameId);
  }
  // A message from an older document is dropped; one from a newer document
  // whose announcement was missed starts that document's snapshot.
  if (typeof event.frameId === "number" && state.frameId !== null && event.frameId !== state.frameId) {
    if (event.frameId < state.frameId) return state;
    state = startFrame(state, event.frameId);
  } else if (typeof event.frameId === "number" && state.frameId === null) {
    state = { ...state, frameId: event.frameId };
  }
  // Messages count only once the origin they were checked against is known.
  if (state.origin.status !== "verified") return state;
  const message = event.message;
  if (!isObject(message)) return state;
  if (message.v === 2) {
    state = { ...state, v2: reduceV2(state.v2 ?? initialV2(), message, event.receivedAt) };
  }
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
  | { status: "reported"; data: unknown; seq: number; receivedAt: number; expiredAt: string | null }
  | V2View;

// What a v2 form's State shows. `headline` is the one thing it says first;
// `edit` is a newer local edit (pending, or rejected by its compile), shown
// above `accepted`, the last data the form committed. `accepted.earlier` marks
// accepted data shown beneath something newer: a pending or rejected edit, or
// a load that is running again or failed.
export type V2View = {
  status: "v2";
  headline: "loading" | "load-failed" | "load-diagnostics" | "loaded" | "accepted" | "pending" | "rejected";
  reason?: string;
  errors?: ReportedDiagnostic[];
  edit?: { label: "pending" | "rejected"; editSeq: number; data: unknown };
  accepted?: { editSeq: number; data: unknown; errors: ReportedDiagnostic[]; earlier: boolean };
  // The initial load had blocking diagnostics and nothing has been accepted.
  noAcceptedData: boolean;
  expiredAt: string | null;
};

function viewOfV2(v2: V2State, expiredAt: string | null): V2View {
  const { accepted, local, rejected } = v2;
  const acceptedSeq = accepted?.editSeq ?? 0;
  const noAcceptedData = !accepted && v2.phase === "load-diagnostics";
  const acceptedAs = (earlier: boolean) => (accepted ? { accepted: { editSeq: accepted.editSeq, data: accepted.data, errors: accepted.errors, earlier } } : {});
  // A load running again, or failed: whatever was accepted before is earlier data.
  if (v2.phase === "loading") return { status: "v2", headline: "loading", ...acceptedAs(true), noAcceptedData: false, expiredAt };
  if (v2.phase === "load-failed") {
    return { status: "v2", headline: "load-failed", reason: v2.loadFailure ?? undefined, ...acceptedAs(true), noAcceptedData, expiredAt };
  }
  // The latest local edit, when it is newer than what was accepted.
  const edit = local && local.editSeq > acceptedSeq ? local : null;
  if (edit) {
    const failed = rejected && rejected.editSeq === edit.editSeq ? rejected : null;
    if (failed) {
      return {
        status: "v2",
        headline: "rejected",
        ...(failed.outcome === "diagnostics" ? { errors: failed.errors } : { reason: failed.reason }),
        edit: { label: "rejected", editSeq: edit.editSeq, data: edit.data },
        ...acceptedAs(true),
        noAcceptedData,
        expiredAt,
      };
    }
    return { status: "v2", headline: "pending", edit: { label: "pending", editSeq: edit.editSeq, data: edit.data }, ...acceptedAs(true), noAcceptedData, expiredAt };
  }
  if (accepted) {
    return { status: "v2", headline: accepted.editSeq === 0 ? "loaded" : "accepted", ...acceptedAs(false), noAcceptedData: false, expiredAt };
  }
  if (v2.phase === "load-diagnostics") return { status: "v2", headline: "load-diagnostics", errors: v2.loadErrors, noAcceptedData, expiredAt };
  // "loaded" always carries its data; nothing else is left to say.
  return { status: "v2", headline: "loading", noAcceptedData: false, expiredAt };
}

export function viewOfSnapshot(state: SnapshotState): SnapshotView {
  if (state.origin.status === "pending") return { status: "verifying" };
  if (state.origin.status === "failed") return { status: "unverified", reason: state.origin.reason };
  if (state.v2) return viewOfV2(state.v2, state.expiredAt);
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
