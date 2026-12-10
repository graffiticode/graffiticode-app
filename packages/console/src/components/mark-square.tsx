import { UNMARKED_STROKE } from "../lib/marks";

// The unmarked mark: an empty square with a light border.
export default function MarkSquare({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-block h-2 w-2 flex-shrink-0 ${className}`}
      style={{ border: `1px solid ${UNMARKED_STROKE}`, background: "white" }}
      role="img"
      aria-label="Unmarked"
      title="Unmarked"
    />
  );
}
