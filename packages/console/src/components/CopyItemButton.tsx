import React, { useState } from 'react';
import { DocumentDuplicateIcon } from '@heroicons/react/24/outline';
import { copyFailureMessage, copyFailureReason } from '../lib/copy-feedback';

// The menu's "Make a copy": runs the copy, and on a refusal or failure says so in the menu
// (sanitized: lib/copy-feedback.ts) instead of only logging it.
export default function CopyItemButton({ onCopy, onCopied, disabled = false }: {
  onCopy: () => Promise<{ id?: string } | null | undefined>;
  onCopied: () => void;
  // Not signed in yet: nothing to copy as.
  disabled?: boolean;
}) {
  const [isCopying, setIsCopying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handleClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isCopying || disabled) return;
    setIsCopying(true);
    setError(null);
    try {
      const newItem = await onCopy();
      if (newItem && newItem.id) onCopied();
      else setError(copyFailureMessage(null));
    } catch (err) {
      // Never the error itself: a GraphQL client error carries the request's variables, which
      // include the item's chat transcript. Only a fixed reason code.
      console.error('Failed to copy item', { reason: copyFailureReason(err) });
      setError(copyFailureMessage(err));
    } finally {
      setIsCopying(false);
    }
  };
  return (
    <>
      <button
        onClick={handleClick}
        disabled={isCopying || disabled}
        className="flex items-center w-full px-3 py-2 text-xs text-gray-700 hover:bg-gray-100 rounded-none disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <DocumentDuplicateIcon className="h-4 w-4 mr-2" />
        <span>{isCopying ? 'Copying...' : 'Make a copy'}</span>
      </button>
      {error && (
        <p role="alert" className="px-3 pb-2 text-xs text-red-700">{error}</p>
      )}
    </>
  );
}
