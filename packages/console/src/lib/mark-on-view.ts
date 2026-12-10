// Marking what the gallery showed (core markItemViewed, marks.ts).
//
// The gallery calls mark(id, revision, unmarkSeq) once an unmarked item's revision is
// on screen. This de-duplicates requests per item, revision and unmark, turns the
// row's square green optimistically while one is in flight, and retries a failed one
// on a timer: identical polls don't re-run the effects that would otherwise call it
// again. A retry first checks that the same revision and unmark are still shown.
//
// The server marks only that revision and that unmark, so a request delayed across a
// newer revision or a later Unmark (in any tab) marks nothing.

type Handle = unknown;

export type MarkState = { mark: number; contentRevision: number; unmarkSeq: number };

export type MarkOnViewDeps = {
  send: (id: string, revision: number, unmarkSeq: number) => Promise<MarkState>;
  // Whether the gallery still shows this revision of this item, eligible under this unmark.
  stillDisplayed: (id: string, revision: number, unmarkSeq: number) => boolean;
  // After each settle: revalidate the items list and the language summary.
  onSettled: (id: string) => void;
  // The marked set changed: re-render the squares.
  onChange: () => void;
  schedule?: (fn: () => void, ms: number) => Handle;
  cancel?: (handle: Handle) => void;
  log?: (message: string, error: unknown) => void;
};

export const UNMARKED = 6;
export const markRetryDelayMs = (failures: number) => Math.min(30_000, 2_000 * 2 ** Math.max(0, failures - 1));

const keyOf = (id: string, revision: number, unmarkSeq: number) => `${id}:${revision}:${unmarkSeq}`;

export class MarkOnView {
  private marked = new Set<string>();
  private inFlight = new Map<string, Promise<void>>();
  private failures = new Map<string, number>();
  private timers = new Map<string, Handle>();
  // Bumped by reset(): a request from before it settles into nothing.
  private generation = 0;
  private deps: Required<MarkOnViewDeps>;

  constructor(deps: MarkOnViewDeps) {
    this.deps = {
      schedule: (fn, ms) => setTimeout(fn, ms),
      cancel: (h) => clearTimeout(h as any),
      log: (m, e) => console.warn(m, e),
      ...deps,
    };
  }

  // Whether a row shows green because this revision and unmark are being (or were) marked here.
  isMarked(id: string, revision: number, unmarkSeq: number) {
    return this.marked.has(keyOf(id, revision, unmarkSeq));
  }

  // A first attempt is skipped once a failure is recorded for the key: from then on
  // the retry timer owns it, unless the user asks again (`explicit`, a reselect),
  // which goes at once.
  mark(id: string, revision: number, unmarkSeq: number, { explicit = false }: { explicit?: boolean } = {}) {
    const key = keyOf(id, revision, unmarkSeq);
    if (this.inFlight.has(key)) return;
    if (!explicit && this.failures.has(key) && this.timers.has(key)) return;
    this.cancelTimer(key);
    this.marked.add(key);
    this.deps.onChange();
    const generation = this.generation;
    const p = this.deps.send(id, revision, unmarkSeq).then(
      (state) => {
        if (generation !== this.generation) return;
        this.inFlight.delete(key);
        this.failures.delete(key);
        // Still unmarked: newer content landed, or it was unmarked again, since.
        if (state.mark === UNMARKED) this.marked.delete(key);
        this.deps.onChange();
        this.deps.onSettled(id);
      },
      (error) => {
        if (generation !== this.generation) return;
        this.inFlight.delete(key);
        this.marked.delete(key);
        const failures = (this.failures.get(key) ?? 0) + 1;
        this.failures.set(key, failures);
        this.deps.log(`markItemViewed failed for ${key}`, error);
        this.timers.set(key, this.deps.schedule(() => {
          this.timers.delete(key);
          if (this.deps.stillDisplayed(id, revision, unmarkSeq)) this.mark(id, revision, unmarkSeq, { explicit: true });
        }, markRetryDelayMs(failures)));
        this.deps.onChange();
        this.deps.onSettled(id);
      },
    );
    this.inFlight.set(key, p);
  }

  // Retries for anything but this item are dropped (a selection change), or all of
  // them (an account change, unmount).
  cancelRetries(keepItemId: string | null = null) {
    for (const key of Array.from(this.timers.keys())) {
      if (keepItemId !== null && key.startsWith(`${keepItemId}:`)) continue;
      this.cancelTimer(key);
    }
  }

  // The item was unmarked again (this tab's Unmark): what was marked here no longer
  // applies, and its retries stop.
  forget(id: string) {
    const prefix = `${id}:`;
    for (const key of Array.from(this.marked)) if (key.startsWith(prefix)) this.marked.delete(key);
    for (const key of Array.from(this.failures.keys())) if (key.startsWith(prefix)) this.failures.delete(key);
    for (const key of Array.from(this.timers.keys())) if (key.startsWith(prefix)) this.cancelTimer(key);
    this.deps.onChange();
  }

  reset() {
    this.generation += 1;
    this.cancelRetries(null);
    this.marked.clear();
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
