// Marked and unmarked items.
//
// An item is unmarked (mark 6, drawn as an empty square) when content reached it
// from outside the console (an MCP or OpenAPI create or revision, a share, a claim)
// or when the user chose Unmark. Opening it in the console marks it green
// (markItemViewed in items.ts). The console's items list has a filter for it, and
// the nav bar and the language selector show a dot where unmarked items exist.
//
// Two counters make marking on view safe against races: `contentRevision`
// (content-revision.ts) and `unmarkSeq`, which every transition to 6 increments. A
// view marks only the revision and the unmark it showed, so a delayed request can't
// mark newer content or undo a later Unmark.
//
// Who wrote is the write's `origin`, passed by each transport, and never the item's
// `client` tag. The tag is a filter label: the console's New Item copies the active
// filter into it, and copies inherit their source's tag.
//
// Transition (until Release B retires it): the `unviewed` flag that console release
// rmxi1al8h reads is written alongside the mark, and a fence (MARKS_FENCE_PATH) can
// switch every writer of mark 6 back to the flag alone, for a rollback. Every
// transaction that could write mark 6 reads the fence before writing.
import { db } from "./db.js";
import { ConflictError } from "./errors.js";

export const GREEN_MARK = 1;
export const HIDDEN_MARK = 5;
export const UNMARKED_MARK = 6;
export const MARK_IDS = [1, 2, 3, 4, 5, 6];

// Legacy: the shipped console reads it. Dual-written until Release B.
export const UNVIEWED_FIELD = "unviewed";

export type UnmarkSource = "user" | "external";

export type WriteOrigin = "external";

export const isExternalOrigin = (origin: unknown): origin is WriteOrigin => origin === "external";

// GraphQL and other transports receive origin as a string. Anything but "external"
// is treated as a console write.
export const parseWriteOrigin = (origin: unknown): WriteOrigin | undefined =>
  isExternalOrigin(origin) ? origin : undefined;

// Whether a copy for another holder (share, claim) will have content to show: a task, or
// the program getItems/getItem re-post under the holder's uid. A copy without either (a
// failed generation) is never listed, so it arrives marked.
export const isRenderableCopy = (source: any) =>
  (typeof source?.taskId === "string" && source.taskId !== "") || (source?.code !== undefined && source?.code !== null);

export const isUnmarked = (data: any) => Number(data?.mark) === UNMARKED_MARK;
export const unmarkSeqOf = (data: any): number => {
  const n = Number(data?.unmarkSeq);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

// The rollback fence: `system/marks-protocol { unmarkedWrites: false }` stops every
// writer of mark 6. Absent means on. Read with tx.get, so a write can't commit
// mark 6 after the fence document is written.
export const MARKS_FENCE_PATH = "system/marks-protocol";
export async function readMarksFence(tx: FirebaseFirestore.Transaction): Promise<boolean> {
  const snap = await tx.get(db().doc(MARKS_FENCE_PATH));
  return !(snap.exists && snap.data()?.unmarkedWrites === false);
}

export class UnmarkDisabledError extends ConflictError {
  constructor() {
    super("unmark-disabled", "Unmarking is turned off for now.");
  }
}

// The fields an external content write adds to an existing item, from the item as
// its transaction read it. A hidden item stays hidden.
export function externalUnmarkWrites(fresh: any, fenceOn: boolean): Record<string, unknown> {
  if (Number(fresh?.mark) === HIDDEN_MARK) return {};
  if (!fenceOn) return { [UNVIEWED_FIELD]: true };
  if (isUnmarked(fresh)) return { [UNVIEWED_FIELD]: true, unmarkSource: "external" };
  return { mark: UNMARKED_MARK, unmarkSeq: unmarkSeqOf(fresh) + 1, unmarkSource: "external", [UNVIEWED_FIELD]: true };
}

// The fields of a new document that arrives unmarked (an external create, a share,
// a claim). With the fence off, the shipped behaviour: flagged, and never mark 6.
export function newUnmarkedFields(fenceOn: boolean, mark: unknown): Record<string, unknown> {
  if (!fenceOn) return { [UNVIEWED_FIELD]: true, mark: Number(mark) === UNMARKED_MARK || !mark ? GREEN_MARK : mark };
  return { mark: UNMARKED_MARK, unmarkSeq: 1, unmarkSource: "external", [UNVIEWED_FIELD]: true };
}

// A copy that doesn't arrive unmarked (nothing to render) never keeps the source's 6.
export const markedCopyMark = (mark: unknown) => (Number(mark) === UNMARKED_MARK || !mark ? GREEN_MARK : mark);

// The user's own mark change, from the item as its transaction read it. Unmark
// (mark 6) works from any mark; any other mark classifies the item.
export function manualMarkWrites(fresh: any, mark: number, fenceOn: boolean): Record<string, unknown> {
  if (mark === UNMARKED_MARK) {
    if (!fenceOn) throw new UnmarkDisabledError();
    if (isUnmarked(fresh)) return {};
    return { mark: UNMARKED_MARK, unmarkSeq: unmarkSeqOf(fresh) + 1, unmarkSource: "user", [UNVIEWED_FIELD]: true };
  }
  return {
    mark,
    ...(isUnmarked(fresh) || fresh?.[UNVIEWED_FIELD] === true ? { [UNVIEWED_FIELD]: false } : {}),
  };
}

// Marking on view: only the revision and the unmark that were shown.
export function viewedWrites(fresh: any, revision: number, unmarkSeq: number): Record<string, unknown> | null {
  if (!isUnmarked(fresh)) return null;
  if ((fresh.contentRevision ?? 0) > revision) return null;
  if (unmarkSeqOf(fresh) !== unmarkSeq) return null;
  return { mark: GREEN_MARK, [UNVIEWED_FIELD]: false };
}

// The shipped console's acknowledgement, which carries no unmark token.
export type LegacyAck = { writes: Record<string, unknown> | null; refused: boolean };
export function legacyViewedWrites(fresh: any, revision: number): LegacyAck {
  const head = fresh?.contentRevision ?? 0;
  if (!isUnmarked(fresh)) {
    // Not yet migrated: the old flag clear, with its revision check.
    if (fresh?.[UNVIEWED_FIELD] === true && !fresh?.unmarkSource && head <= revision) {
      return { writes: { [UNVIEWED_FIELD]: false }, refused: false };
    }
    return { writes: null, refused: false };
  }
  if (fresh.unmarkSource === "user") return { writes: null, refused: true };
  if (head <= revision) return { writes: { mark: GREEN_MARK, [UNVIEWED_FIELD]: false }, refused: false };
  return { writes: null, refused: false };
}

// What a legacy client is told: unmarked reads as green with the old flag.
export const legacyUnviewed = (data: any) => isUnmarked(data) || data?.[UNVIEWED_FIELD] === true;
export const legacyMark = (data: any) => (isUnmarked(data) ? GREEN_MARK : data?.mark);
