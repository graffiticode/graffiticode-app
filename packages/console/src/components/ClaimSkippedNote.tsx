import React from 'react';

// The claim page's report of the survey responses (L0182) a claim left in the trial workspace:
// a survey response is continued by its own action, never copied, so it isn't among the saved
// items. A skipped one may already have been continued (its read-only original stays in the
// workspace). Nothing is shown when none were skipped.
export function claimSkippedText(count: number): string | null {
  if (!Number.isInteger(count) || count <= 0) return null;
  const what = count === 1 ? '1 survey response was' : `${count} survey responses were`;
  return `${what} not copied by this action. Survey responses are continued to your account separately, never copied, and their originals stay in the trial workspace.`;
}

export default function ClaimSkippedNote({ count, className = '' }: { count: number; className?: string }) {
  const text = claimSkippedText(count);
  if (!text) return null;
  return <p role="note" className={`text-sm text-gray-600 ${className}`}>{text}</p>;
}
