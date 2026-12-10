// The blue dot for a place that holds unmarked items (core/src/marks.ts): the nav
// bar's Items link and a language in the selector. Same size and colour as the items
// header menu's "filters changed" dot.
export default function UnmarkedDot({ className = "", label = "Has unmarked items" }: { className?: string; label?: string }) {
  return (
    <span className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full bg-blue-500 ${className}`} role="img" aria-label={label} title={label} />
  );
}
