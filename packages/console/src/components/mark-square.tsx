import { UNMARKED_STROKE, markById, type RowSquare } from "../lib/marks";

// A row's mark square (lib/marks.ts rowSquare): empty with a light border while the
// item is unmarked, green once it was marked on view here.
export default function MarkSquare({ state, className = "" }: { state: RowSquare; className?: string }) {
  if (!state) return null;
  const unmarked = state === "unmarked";
  const label = unmarked ? "Unmarked" : "Marked";
  return (
    <span
      className={`inline-block h-2 w-2 flex-shrink-0 ${className}`}
      style={unmarked ? { border: `1px solid ${UNMARKED_STROKE}`, background: "white" } : { background: markById(1).color! }}
      role="img"
      aria-label={label}
      title={label}
    />
  );
}
