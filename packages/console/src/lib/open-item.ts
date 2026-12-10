// The open item in the gallery: what the editor shows (applied), and the load in
// flight. Pure helpers; the gallery owns the refs.

// `markableSeq`: the unmark this tab may mark on view (core marks.ts), set only by a
// load that applied the item or an explicit reopen. `observedSeq`: the latest unmark a
// poll showed. They differ after an Unmark elsewhere, which must wait for a reopen.
export type AppliedItem = { id: string; taskId: string | null; revision: number; updated: number; markableSeq: number; observedSeq: number };

export type PendingLoad = { token: number; uid: string; item: any; revision: number; force: boolean };

export type DeferredLoad = PendingLoad & { src: string; epoch: number };

// An item's content revision; 0 before its first revision (and for older items).
export const revisionOf = (item: any): number => {
  const r = Number(item?.contentRevision);
  return Number.isFinite(r) && r >= 0 ? r : 0;
};

const updatedOf = (item: any): number => Number(item?.updated) || 0;

export const unmarkSeqOf = (item: any): number => {
  const n = Number(item?.unmarkSeq);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

export const appliedOf = (item: any): AppliedItem => ({
  id: item.id,
  taskId: item.taskId ?? null,
  revision: revisionOf(item),
  updated: updatedOf(item),
  markableSeq: unmarkSeqOf(item),
  observedSeq: unmarkSeqOf(item),
});

// Whether the server's `item` is newer than what is shown: by revision, then (for
// items whose revisions don't differ, such as older ones at 0) by `updated`.
export function isNewerThanApplied(item: any, applied: AppliedItem | null): boolean {
  if (!applied || applied.id !== item?.id) return true;
  const r = revisionOf(item);
  if (r !== applied.revision) return r > applied.revision;
  return updatedOf(item) > applied.updated;
}

export const parseHelp = (help: unknown): any[] => {
  if (Array.isArray(help)) return help;
  if (typeof help !== "string" || !help) return [];
  try {
    const parsed = JSON.parse(help);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
