// The gallery's content saves, one queue per item.
//
// Saves of one item are sent one at a time, in edit order, and only the latest
// unsent draft is kept. Each save is conditional (core updateItem with
// clientSaveId/baseRevision): its id is fixed for the draft, so a retry of a save
// whose response was lost returns that save's receipt instead of writing again,
// and its base revision makes a save built on content that has since moved on
// fail as a conflict instead of overwriting it.
//
// The base is the queue's own: the revision its last confirmed save committed
// (or, before any, the revision the editor showed when the queue was created).
// It is never read from what the gallery displays, which can belong to another
// item by the time a background queue sends.
//
// The queue decides nothing about the display. It reports what happened
// (SaveQueueEvent) and the gallery acts on it.

export type DraftFields = {
  taskId: string;
  help: string;
  upstreamLangs: string[];
  source?: string;
  label?: string;
};

export type Draft = DraftFields & {
  clientSaveId: string;
  // Set when the draft is first sent, from the queue's confirmed base; every
  // retry reuses it.
  baseRevision: number | null;
  // "Keep mine": the unmarked revision (and unmark) this draft replaces, which the save
  // marks green when it commits, if it is still that revision and unmark.
  markThrough?: { revision: number; unmarkSeq: number };
  // The gallery's edit counter when the draft was made.
  editSeq: number;
};

export type SaveResult = {
  savedRevision: number;
  savedTaskId: string | null;
  savedUpdated: string | null;
  headRevision: number;
  headTaskId: string | null;
  // The whole item the server answered with.
  item: any;
};

export type SaveFailure =
  | { kind: "transient"; error: unknown }
  | { kind: "conflict"; currentRevision: number | null; currentTaskId: string | null; error: unknown }
  | { kind: "permanent"; error: unknown };

export type StopReason = "conflict" | "error";

export type SaveQueueEvent =
  | { type: "saved"; itemId: string; draft: Draft; result: SaveResult }
  | { type: "failed"; itemId: string; draft: Draft; failure: SaveFailure; attempt: number }
  | { type: "conflict"; itemId: string; currentRevision: number | null; currentTaskId: string | null }
  | { type: "stopped"; itemId: string; reason: StopReason; failure: SaveFailure | null }
  | { type: "drained"; itemId: string };

type Handle = unknown;

export type SaveQueueDeps = {
  send: (itemId: string, draft: Draft) => Promise<SaveResult>;
  classify: (error: unknown) => SaveFailure;
  onEvent: (event: SaveQueueEvent) => void;
  // Whether the editor holds local content newer than any queued draft. A save
  // that finds the item moved on past it then pauses instead of draining.
  hasLocalDraft?: (itemId: string) => boolean;
  newId?: () => string;
  schedule?: (fn: () => void, ms: number) => Handle;
  cancel?: (handle: Handle) => void;
};

// Consecutive transient failures before the queue stops and waits for the user.
export const MAX_TRANSIENT_FAILURES = 6;
export const retryDelayMs = (failures: number) => Math.min(30_000, 2_000 * 2 ** Math.max(0, failures - 1));

type ItemQueue = {
  confirmedBase: number;
  inFlight: Draft | null;
  // A draft whose commit is unknown (its request failed): resent, with the same
  // id, before anything newer.
  retry: Draft | null;
  next: Draft | null;
  failures: number;
  timer: Handle | null;
  stopped: StopReason | null;
};

let seq = 0;
const defaultId = () => {
  const c: any = (globalThis as any).crypto;
  if (c?.randomUUID) return c.randomUUID();
  seq += 1;
  return `save-${Date.now().toString(36)}-${seq}`;
};

const sameContent = (a: DraftFields, b: DraftFields) =>
  a.taskId === b.taskId && a.help === b.help && JSON.stringify(a.upstreamLangs ?? []) === JSON.stringify(b.upstreamLangs ?? []);

export class SaveQueue {
  private queues = new Map<string, ItemQueue>();
  private deps: Required<Omit<SaveQueueDeps, "hasLocalDraft">> & Pick<SaveQueueDeps, "hasLocalDraft">;

  constructor(deps: SaveQueueDeps) {
    this.deps = {
      newId: defaultId,
      schedule: (fn, ms) => setTimeout(fn, ms),
      cancel: (h) => clearTimeout(h as any),
      ...deps,
    };
  }

  // Queue the latest content of an item. `base` is the revision the editor showed;
  // it seeds a new queue's confirmed base and is otherwise ignored.
  // A draft with the same content as the latest one pending is not queued again: a
  // code and a help change can land separately and trigger the same save twice.
  enqueue(itemId: string, fields: DraftFields, editSeq: number, base: number) {
    const q = this.ensure(itemId, base);
    const latest = q.next ?? q.retry ?? q.inFlight;
    if (latest && sameContent(latest, fields)) {
      latest.editSeq = Math.max(latest.editSeq, editSeq);
      return;
    }
    q.next = { ...fields, clientSaveId: this.deps.newId(), baseRevision: null, editSeq };
    this.pump(itemId);
  }

  // Whether anything is pending for an item whose content equals `fields`.
  isPending(itemId: string, fields: DraftFields) {
    const q = this.queues.get(itemId);
    const latest = q && (q.next ?? q.retry ?? q.inFlight);
    return Boolean(latest && sameContent(latest, fields));
  }

  // A load applied a newer revision while nothing was queued: later drafts build on it.
  rebase(itemId: string, revision: number) {
    const q = this.queues.get(itemId);
    if (!q) return;
    if (this.isDrained(itemId) && !q.stopped && revision > q.confirmedBase) q.confirmedBase = revision;
  }

  // Nothing waiting to be sent or confirmed. A stopped queue counts as drained: it
  // sends nothing more until the user acts, and must not hold back live sync.
  isDrained(itemId: string) {
    const q = this.queues.get(itemId);
    if (!q) return true;
    if (q.stopped) return true;
    return !q.inFlight && !q.retry && !q.next;
  }

  stopped(itemId: string): StopReason | null {
    return this.queues.get(itemId)?.stopped ?? null;
  }

  confirmedBase(itemId: string): number | null {
    return this.queues.get(itemId)?.confirmedBase ?? null;
  }

  // Retry after a stop for an error: resend what is pending, with its original id
  // and base, so it is still conditional.
  resume(itemId: string) {
    const q = this.queues.get(itemId);
    if (!q || q.stopped !== "error") return;
    q.stopped = null;
    q.failures = 0;
    this.pump(itemId);
  }

  // "Keep mine" after a conflict: the local content replaces revision
  // `currentRevision`, and marks it green only if the save commits.
  keepMine(itemId: string, currentRevision: number, currentUnmarkSeq: number, fields: DraftFields, editSeq: number) {
    const q = this.ensure(itemId, currentRevision);
    this.clearTimer(q);
    q.stopped = null;
    q.failures = 0;
    q.retry = null;
    q.confirmedBase = currentRevision;
    q.next = { ...fields, clientSaveId: this.deps.newId(), baseRevision: null, markThrough: { revision: currentRevision, unmarkSeq: currentUnmarkSeq }, editSeq };
    this.pump(itemId);
  }

  // "Load remote" after a conflict: the local drafts are discarded.
  discard(itemId: string) {
    const q = this.queues.get(itemId);
    if (!q) return;
    this.clearTimer(q);
    if (q.inFlight) {
      // Its response still updates the base; nothing after it is sent.
      q.retry = null;
      q.next = null;
      q.stopped = null;
      return;
    }
    this.queues.delete(itemId);
  }

  // A new account: nothing of the previous one's is sent.
  reset() {
    for (const q of this.queues.values()) this.clearTimer(q);
    this.queues.clear();
  }

  private ensure(itemId: string, base: number) {
    let q = this.queues.get(itemId);
    if (!q) {
      q = { confirmedBase: base, inFlight: null, retry: null, next: null, failures: 0, timer: null, stopped: null };
      this.queues.set(itemId, q);
    }
    return q;
  }

  private clearTimer(q: ItemQueue) {
    if (q.timer !== null) {
      this.deps.cancel(q.timer);
      q.timer = null;
    }
  }

  private pump(itemId: string) {
    const q = this.queues.get(itemId);
    if (!q || q.inFlight || q.stopped || q.timer !== null) return;
    const draft = q.retry ?? q.next;
    if (!draft) {
      this.deps.onEvent({ type: "drained", itemId });
      return;
    }
    if (q.retry) q.retry = null;
    else q.next = null;
    if (draft.baseRevision === null) draft.baseRevision = q.confirmedBase;
    q.inFlight = draft;
    this.deps.send(itemId, draft).then(
      (result) => this.settled(itemId, draft, result, null),
      (error) => this.settled(itemId, draft, null, this.deps.classify(error)),
    );
  }

  private settled(itemId: string, draft: Draft, result: SaveResult | null, failure: SaveFailure | null) {
    const q = this.queues.get(itemId);
    if (!q || q.inFlight !== draft) return; // reset or replaced meanwhile
    q.inFlight = null;
    if (result) {
      q.failures = 0;
      // Every confirmed save advances the base, whether or not the display moved.
      if (result.savedRevision > q.confirmedBase) q.confirmedBase = result.savedRevision;
      this.deps.onEvent({ type: "saved", itemId, draft, result });
      if (result.headRevision > result.savedRevision) {
        // Another writer committed after this save. A newer local draft would only
        // conflict: pause with it kept, and let the user choose.
        const local = q.retry ?? q.next;
        if (local || this.deps.hasLocalDraft?.(itemId)) {
          q.stopped = "conflict";
          this.deps.onEvent({ type: "conflict", itemId, currentRevision: result.headRevision, currentTaskId: result.headTaskId });
          return;
        }
      }
      this.pump(itemId);
      return;
    }
    const f = failure!;
    if (f.kind === "conflict") {
      q.stopped = "conflict";
      q.retry = null;
      q.next = null;
      this.deps.onEvent({ type: "conflict", itemId, currentRevision: f.currentRevision, currentTaskId: f.currentTaskId });
      return;
    }
    q.failures += 1;
    this.deps.onEvent({ type: "failed", itemId, draft, failure: f, attempt: q.failures });
    // Unknown whether it committed: it goes first, with its id and base.
    q.retry = draft;
    if (f.kind === "permanent" || q.failures >= MAX_TRANSIENT_FAILURES) {
      q.stopped = "error";
      this.deps.onEvent({ type: "stopped", itemId, reason: "error", failure: f });
      return;
    }
    q.timer = this.deps.schedule(() => {
      q.timer = null;
      this.pump(itemId);
    }, retryDelayMs(q.failures));
  }
}

// The request a draft becomes: content only. Name, mark and visibility are the list's
// explicit actions; an autosave that carried them could restore a stale value (the
// server ignores them on autosaves too: core updateItem).
export const draftPayload = (draft: Draft) => ({
  taskId: draft.taskId,
  help: draft.help,
  upstreamLangs: draft.upstreamLangs,
  source: draft.source,
  label: draft.label,
  clientSaveId: draft.clientSaveId,
  baseRevision: draft.baseRevision ?? undefined,
  markThrough: draft.markThrough,
});

// How a failed save is handled, from the GraphQL error the fetcher rejects with.
export function classifySaveError(error: any): SaveFailure {
  const gqlErrors = error?.response?.errors;
  const ext = Array.isArray(gqlErrors) ? gqlErrors[0]?.extensions : undefined;
  const reason = ext?.conflictReason;
  if (reason === "stale-revision") {
    return {
      kind: "conflict",
      currentRevision: typeof ext.currentRevision === "number" ? ext.currentRevision : null,
      currentTaskId: typeof ext.currentTaskId === "string" ? ext.currentTaskId : null,
      error,
    };
  }
  // A generation holds the item for now; it lets go when it finishes.
  if (reason === "generation_in_progress") return { kind: "transient", error };
  const status = error?.response?.status;
  if (typeof status === "number" && (status >= 500 || status === 429 || status === 408)) return { kind: "transient", error };
  const code = ext?.code;
  if (code === "invalid_input" || code === "not_found" || code === "forbidden" || code === "unauthenticated" || code === "conflict") {
    return { kind: "permanent", error };
  }
  if (Array.isArray(gqlErrors) && /not found|cannot be made public|refused/i.test(String(gqlErrors[0]?.message ?? ""))) {
    return { kind: "permanent", error };
  }
  // No response (network), or a server failure without a stable code: retry, capped.
  return { kind: "transient", error };
}
