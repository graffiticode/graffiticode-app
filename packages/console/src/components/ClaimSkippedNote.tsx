import React from 'react';

// The claim page's report of the survey responses (L0182) a claim left in the trial workspace:
// a survey response is continued by its own action, never copied, so it isn't among the saved
// items. Nothing is shown when none were skipped.
export function claimSkippedText(count: number): string | null {
  if (!Number.isInteger(count) || count <= 0) return null;
  const what = count === 1 ? '1 survey response was' : `${count} survey responses were`;
  return `${what} not saved. Survey responses are continued to your account separately, not copied; they stay in the trial workspace until then.`;
}

export default function ClaimSkippedNote({ count, className = '' }: { count: number; className?: string }) {
  const text = claimSkippedText(count);
  if (!text) return null;
  return <p role="note" className={`text-sm text-gray-600 ${className}`}>{text}</p>;
}
