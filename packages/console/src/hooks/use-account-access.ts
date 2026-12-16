import useSWR from 'swr';
import useGraffiticodeAuth from '@graffiticode/auth-react';
import { paymentsGet } from '../utils/payments-client';

export interface AccountAccess {
  tier: 'paid' | 'free';
  reason: string;
  until: string | null;
  since?: string | null;
  enforced: boolean;
}

/**
 * The signed-in account's plan access (Free or paid), from /api/payments/usage
 * (the same SWR entry as useUsageStatus, so no extra request).
 *
 * `isFree` is true only for a known Free account while enforcement is on;
 * while the answer is loading or unknown, nothing is disabled (the server
 * still refuses what a Free account can't do).
 */
export function useAccountAccess(): { access: AccountAccess | null; isFree: boolean; showFreeBadge: boolean; loading: boolean } {
  const { user } = useGraffiticodeAuth();
  const { data, error } = useSWR<any>(
    user ? `payments-usage:${user.uid}` : null,
    () => paymentsGet(user, 'usage').then((r) => r.data),
    { revalidateOnFocus: true },
  );
  const access: AccountAccess | null = data?.access ?? null;
  const free = access?.tier === 'free';
  return {
    access,
    isFree: free && access?.enforced === true,
    showFreeBadge: free,
    loading: !!user && !data && !error,
  };
}
