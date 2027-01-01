// L0189 R1 slice 5: the console side of the frame protocol
// (graffiticode docs/l0189-r1-slice5-design.md, "The frame protocol" and
// "Implementation rules"). The L0189 form in the item preview asks this host
// for the item's frame records, a frame's display and settings changes; the
// host answers through console GraphQL with the signed-in user's auth, so the
// form's origin never gets frame access of its own.
//
// Every message is `{ v: FRAMES_PROTOCOL, type, ... }` and is handled only
// from the preview iframe's own window at its verified origin. None is
// `data-updated` or keyed by a task ID, so none reaches the compile path.
//
// The three implementation rules:
// 1. Fencing. Each context (an item, a form document, a selected frame) has
//    an ID. A GraphQL answer that arrives after its context ended is dropped,
//    and within one frame a display never replaces a newer display version.
// 2. Recovery. A failed display fetch is retried on the next poll even when
//    the frame's task and display version are unchanged. (The form repeats its
//    hello until answered, so a hello sent before this host existed is answered
//    by a later one.)
// 3. Enforcement. `frame-select` and `frame-settings` name only a frame in
//    the latest listing, and `frame-settings` needs a writable context. The
//    form's disabled controls are feedback; this handler is the permission.
import { isInspectableMessage, type FormOrigin } from "./preview-snapshot";

export const FRAMES_PROTOCOL = "l0189-frames/1";

// One frame record as the form sees it: the `softwareFrames` row with the
// fields of its `record` the panels read.
export type FrameRow = {
  frameId: string;
  viewId: string;
  displayVersion: number;
  state: string;
  displayedTaskId: string | null;
  ack: unknown;
  location: unknown;
  overrides: unknown;
  pins: unknown;
  baseline: unknown;
};
export type AcceptedRevision = { seq: number; taskId: string; at: number };
export type FrameDisplay = {
  viewId: string;
  taskId: string | null;
  displayVersion: number;
  state: string;
  data: unknown;
  error: string | null;
};

// Console GraphQL, as the host calls it. Each call rejects with an error whose
// `code` is a stable reason (see `errorCode`).
export type FramesApi = {
  frames(itemId: string): Promise<FrameRow[]>;
  acceptance(itemId: string): Promise<AcceptedRevision[]>;
  display(itemId: string, frameId: string): Promise<FrameDisplay>;
  settings(itemId: string, frameId: string, settings: Record<string, unknown>): Promise<unknown>;
};

export type Expected = { source: unknown; origin: FormOrigin };
export type Post = (message: Record<string, unknown>) => void;

// A GraphQL refusal's stable reason, or "unavailable". Never its message.
export function errorCode(e: any): string {
  const x = e?.response?.errors?.[0]?.extensions ?? e?.extensions;
  const code = x?.conflictReason ?? x?.reason ?? x?.code ?? e?.code;
  return typeof code === "string" && /^[a-z0-9_-]{1,64}$/i.test(code) ? code : "unavailable";
}

const SETTINGS_KEYS = new Set(["viewId", "overrides", "baseline", "unpin", "reflow", "reset"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type FramesHost = ReturnType<typeof createFramesHost>;

export function createFramesHost({ api, itemId: initialItem, taskId: initialTask, writable: initialWritable }: {
  api: FramesApi;
  itemId: string;
  taskId: string | null;
  writable: boolean;
}) {
  let itemId = initialItem;
  let taskId = initialTask;
  let writable = initialWritable;
  let context = 0;
  let disposed = false;
  // Per context: whether the form said hello, and where to answer it.
  let post: Post | null = null;
  let listed: FrameRow[] | null = null;
  let acceptance: AcceptedRevision[] = [];
  let selected: string | null = null;
  // The selected frame's display: the highest version sent, the listing key
  // it was last shown for (set only on success, so a failed fetch is retried
  // on the next poll even when nothing changed: rule 2), and the key in flight.
  let shownVersion = -1;
  let fetchedKey: string | null = null;
  let inFlight: string | null = null;
  // Listing fetches overlap (a poll and a write's refresh): only a newer one applies.
  let refreshSeq = 0;
  let appliedSeq = 0;

  const newContext = () => {
    context += 1;
    shownVersion = -1;
    fetchedKey = null;
    inFlight = null;
  };
  const live = (ctx: number) => !disposed && ctx === context;
  const send = (type: string, body: Record<string, unknown>) => post?.({ v: FRAMES_PROTOCOL, type, context, ...body });

  const sendFrames = (error?: string) =>
    send("frames", { itemId, writable: writable && !error, frames: listed ?? [], acceptance, selected, ...(error ? { error } : {}) });

  async function refresh() {
    const ctx = context;
    const seq = ++refreshSeq;
    let frames: FrameRow[], log: AcceptedRevision[];
    try {
      [frames, log] = await Promise.all([api.frames(itemId), api.acceptance(itemId)]);
    } catch (e) {
      if (!live(ctx) || seq < appliedSeq) return;
      // With nothing listed yet (another user's item, a free account), the
      // form is told there is nothing it may change; a later failure keeps
      // the last listing and reports the error only.
      if (listed === null) sendFrames(errorCode(e));
      else send("frame-error", { error: errorCode(e) });
      return;
    }
    if (!live(ctx) || seq < appliedSeq) return;
    appliedSeq = seq;
    listed = frames;
    acceptance = log;
    if (!selected || !frames.some(f => f.frameId === selected)) {
      if (selected) newContext();
      selected = frames[0]?.frameId ?? null;
    }
    sendFrames();
    await fetchDisplay();
  }

  async function fetchDisplay() {
    const row = listed?.find(f => f.frameId === selected);
    if (!row) return;
    const key = `${row.frameId}|${row.displayVersion}|${row.displayedTaskId}`;
    if (key === fetchedKey || inFlight === key) return;
    const ctx = context;
    inFlight = key;
    let d: FrameDisplay;
    try {
      d = await api.display(itemId, row.frameId);
    } catch (e) {
      if (!live(ctx)) return;
      inFlight = null;
      send("frame-error", { frameId: row.frameId, error: errorCode(e) });
      return;
    }
    if (!live(ctx)) return;
    inFlight = null;
    if (d.displayVersion < shownVersion) return;
    shownVersion = d.displayVersion;
    fetchedKey = key;
    send("frame-display", { frameId: row.frameId, ...d });
  }

  function select(frameId: unknown) {
    if (typeof frameId !== "string" || !listed?.some(f => f.frameId === frameId)) {
      send("frame-error", { frameId: typeof frameId === "string" ? frameId : null, error: "unlisted-frame" });
      return;
    }
    if (frameId !== selected) {
      newContext();
      selected = frameId;
    }
    sendFrames();
    void fetchDisplay();
  }

  async function settings(frameId: unknown, settings: unknown) {
    if (typeof frameId !== "string" || !listed?.some(f => f.frameId === frameId)) {
      send("frame-error", { frameId: typeof frameId === "string" ? frameId : null, error: "unlisted-frame" });
      return;
    }
    if (!writable) {
      send("frame-error", { frameId, error: "read-only" });
      return;
    }
    if (!isObject(settings) || Object.keys(settings).some(k => !SETTINGS_KEYS.has(k))) {
      send("frame-error", { frameId, error: "invalid-settings" });
      return;
    }
    const ctx = context;
    try {
      await api.settings(itemId, frameId, settings);
    } catch (e) {
      if (live(ctx)) send("frame-error", { frameId, error: errorCode(e) });
      return;
    }
    if (live(ctx)) await refresh();
  }

  return {
    // A message event from anywhere: handled only from the form's window at
    // its verified origin, and only in this protocol. Returns whether it was
    // a protocol message (so the caller never treats it as form data).
    handle(event: { source: unknown; origin: string; data: any }, expected: Expected, reply: Post): boolean {
      const m = event.data;
      if (!isObject(m) || m.v !== FRAMES_PROTOCOL) return false;
      if (disposed || !isInspectableMessage(event, expected)) return true;
      if (m.type === "frames-hello") {
        // The form hosts this preview's task; another task's form is not ours.
        if (m.taskId !== taskId) return true;
        post = reply;
        void refresh();
      } else if (!post) {
        // Nothing before a hello.
      } else if (m.type === "frame-select") {
        select(m.frameId);
      } else if (m.type === "frame-settings") {
        void settings(m.frameId, m.settings);
      }
      return true;
    },
    // The poll: the latest listing and, when it changed or failed, the display.
    tick() {
      if (post && !disposed) return refresh();
      return Promise.resolve();
    },
    // A new form document in the same iframe: it must say hello again.
    reload() {
      newContext();
      post = null;
      listed = null;
      selected = null;
    },
    // The preview moved to another item, or the item's task changed.
    setItem(next: { itemId: string; taskId: string | null; writable: boolean }) {
      if (next.itemId !== itemId) {
        newContext();
        itemId = next.itemId;
        post = null;
        listed = null;
        selected = null;
        acceptance = [];
      }
      taskId = next.taskId;
      writable = next.writable;
    },
    dispose() {
      disposed = true;
      post = null;
    },
    get state() {
      return { context, itemId, selected, listed, writable, answering: !!post };
    },
  };
}
