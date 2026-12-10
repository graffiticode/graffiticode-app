// Item marks (core/src/marks.ts). An item is marked (a colour) or unmarked (6, an
// empty square). Pure, so the selector, the rows and the gallery share one table.

export const GREEN_MARK = 1;
export const UNMARKED_MARK = 6;

export type Mark = { id: number; color: string | null; unmarked?: boolean };

const AMBER = "#E7B416";
const RED = "#D75A5A";
const GREEN = "#2DC937";
const BLUE = "#5FCEFF";
const BLACK = "#000000";
export const UNMARKED_STROKE = "#D1D5DB";

// Display order: unmarked first. Ids are stored data and never change.
export const marks: Mark[] = [
  { id: UNMARKED_MARK, color: null, unmarked: true },
  { id: 1, color: GREEN },
  { id: 2, color: AMBER },
  { id: 3, color: RED },
  { id: 4, color: BLUE },
  { id: 5, color: BLACK },
];

export const markById = (id: unknown): Mark =>
  marks.find(m => m.id === Number(id)) ?? marks.find(m => m.id === GREEN_MARK)!;

export const isUnmarked = (item: any) => Number(item?.mark) === UNMARKED_MARK;

// An item's unmark count; 0 when it was never unmarked.
export const unmarkSeqOf = (item: any): number => {
  const n = Number(item?.unmarkSeq);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

// What a row shows: the empty square while unmarked, a green square once this session
// marked it on view (until the list catches up), nothing otherwise.
export type RowSquare = "unmarked" | "marked-now" | null;
export function rowSquare(item: any, markedHere: (id: string, revision: number, unmarkSeq: number) => boolean, revisionOf: (item: any) => number): RowSquare {
  if (!isUnmarked(item)) return null;
  return markedHere(item.id, revisionOf(item), unmarkSeqOf(item)) ? "marked-now" : "unmarked";
}
