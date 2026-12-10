// The blue dot for content not yet shown in the console (core/src/unviewed.ts). Same
// size and colour as the items header menu's "filters changed" dot.
export default function UnviewedDot({ className = "", label = "New content" }: { className?: string; label?: string }) {
  return (
    <span className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full bg-blue-500 ${className}`} role="img" aria-label={label} title={label} />
  );
}
