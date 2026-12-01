import React from 'react';

// The claim page's note on survey responses (L0182) the claim saved WITHOUT a session of their
// own: an older copy carrying another response's session, or a program with none. Saved as they
// were, they can't be revised; answering again is a new response. A survey response that kept
// its session needs no note. Nothing is shown when there are none.
export function claimSessionText(withoutSession: number): string | null {
  if (!Number.isInteger(withoutSession) || withoutSession <= 0) return null;
  const what = withoutSession === 1 ? '1 survey response was' : `${withoutSession} survey responses were`;
  return `${what} saved as ${withoutSession === 1 ? 'it was' : 'they were'}, without a session of ${withoutSession === 1 ? 'its' : 'their'} own (an older copy, or no session), so ${withoutSession === 1 ? 'it' : 'they'} can't be revised. To answer again, start a new response.`;
}

export default function ClaimSessionNote({ withoutSession, className = '' }: { withoutSession: number; className?: string }) {
  const text = claimSessionText(withoutSession);
  if (!text) return null;
  return <p role="note" className={`text-sm text-gray-600 ${className}`}>{text}</p>;
}
