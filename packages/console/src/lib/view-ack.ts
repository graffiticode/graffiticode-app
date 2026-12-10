// Acknowledging what the gallery displayed (core acknowledgeItemViewed).
//
// The gallery calls acknowledge(id, revision) once a revision's source is on
// screen. This de-duplicates requests per item and revision, hides the row's dot
// optimistically while one is in flight, and retries a failed one on a timer:
// identical polls don't re-run the effects that would otherwise call it again.
// A retry first checks that the same revision is still the one displayed.

type Handle = unknown;

export type ViewAckDeps = {
  send: (id: string, revision: number) => Promise<{ unviewed: boolean; contentRevision: number }>;
  // Whether the gallery still shows this revision of this item.
  stillDisplayed: (id: string, revision: number) => boolean;
  // After each settle: revalidate the items list and the language summary.
  onSettled: (id: string) => void;
  // The acked set changed: re-render the dots.
  onChange: () => void;
  schedule?: (fn: () => void, ms: number) => Handle;
  cancel?: (handle: Handle) => void;
  log?: (message: string, error: unknown) => void;
};

export const ackRetryDelayMs = (failures: number) => Math.min(30_000, 2_000 * 2 ** Math.max(0, failures - 1));

const keyOf = (id: string, revision: number) => `${id}:${revision}`;

export class ViewAcknowledger {
  private acked = new Set<string>();
  private inFlight = new Map<string, Promise<void>>();
  private failures = new Map<string, number>();
  private timers = new Map<string, Handle>();
  // Bumped by reset(): a request from before it settles into nothing.
  private generation = 0;
  private deps: Required<ViewAckDeps>;

  constructor(deps: ViewAckDeps) {
    this.deps = {
      schedule: (fn, ms) => setTimeout(fn, ms),
      cancel: (h) => clearTimeout(h as any),
      log: (m, e) => console.warn(m, e),
      ...deps,
    };
  }

  // Whether a row's dot is hidden because this revision is being (or was) acknowledged.
  isAcked(id: string, revision: number) {
    return this.acked.has(keyOf(id, revision));
  }

  // A first attempt (`retry: false`) is skipped once a failure is recorded for the
  // key: from then on the retry timer owns it, unless the user asks again
  // (`explicit`, a reselect), which goes at once.
  acknowledge(id: string, revision: number, { explicit = false }: { explicit?: boolean } = {}) {
    const key = keyOf(id, revision);
    if (this.inFlight.has(key)) return;
    if (!explicit && this.failures.has(key) && this.timers.has(key)) return;
    this.cancelTimer(key);
    this.acked.add(key);
    this.deps.onChange();
    const generation = this.generation;
    const p = this.deps.send(id, revision).then(
      (state) => {
        if (generation !== this.generation) return;
        this.inFlight.delete(key);
        this.failures.delete(key);
        // Still unviewed: newer content landed since; its own revision will be acknowledged when shown.
        if (state.unviewed && state.contentRevision > revision) this.acked.delete(key);
        this.deps.onChange();
        this.deps.onSettled(id);
      },
      (error) => {
        if (generation !== this.generation) return;
        this.inFlight.delete(key);
        this.acked.delete(key);
        const failures = (this.failures.get(key) ?? 0) + 1;
        this.failures.set(key, failures);
        this.deps.log(`acknowledgeItemViewed failed for ${key}`, error);
        this.timers.set(key, this.deps.schedule(() => {
          this.timers.delete(key);
          if (this.deps.stillDisplayed(id, revision)) this.acknowledge(id, revision, { explicit: true });
        }, ackRetryDelayMs(failures)));
        this.deps.onChange();
        this.deps.onSettled(id);
      },
    );
    this.inFlight.set(key, p);
  }

  // Retries for anything but this item are dropped (a selection change), or all
  // of them (an account change, unmount).
  cancelRetries(keepItemId: string | null = null) {
    for (const key of Array.from(this.timers.keys())) {
      if (keepItemId !== null && key.startsWith(`${keepItemId}:`)) continue;
      this.cancelTimer(key);
    }
  }

  reset() {
    this.generation += 1;
    this.cancelRetries(null);
    this.acked.clear();
    this.inFlight.clear();
    this.failures.clear();
    this.deps.onChange();
  }

  private cancelTimer(key: string) {
    const t = this.timers.get(key);
    if (t !== undefined) {
      this.deps.cancel(t);
      this.timers.delete(key);
    }
  }
}
