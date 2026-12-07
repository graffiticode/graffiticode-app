// An item's compiled data, as the Data tab reads it (error handling 3d).
// Automatic retries follow the failure's recovery (retriesAutomatically):
// SWR's default would retry every error, `none` included.
import useSWR from "swr";
import { retriesAutomatically } from "@graffiticode-app/core/lib/compile-problems";
import { getData } from "../utils/swr/fetchers";

export const RETRY_INTERVAL_MS = 5000;

// SWR's onErrorRetry, with the recovery deciding: an exponential backoff from
// `interval` while the failure allows it, and nothing otherwise.
export const dataErrorRetry = (interval = RETRY_INTERVAL_MS) =>
  (error: unknown, _key: unknown, _config: unknown, revalidate: (opts: { retryCount: number }) => void, { retryCount }: { retryCount: number }) => {
    if (!retriesAutomatically(error, retryCount)) return;
    setTimeout(() => revalidate({ retryCount }), interval * 2 ** (retryCount - 1));
  };

export function useItemData(
  { user, id }: { user: any; id: string | null | undefined },
  { fetch = getData, retryInterval = RETRY_INTERVAL_MS }: { fetch?: (params: { user: any; id: string }) => Promise<any>; retryInterval?: number } = {},
) {
  return useSWR(
    // Partitioned by the signed-in audience, like the model's key: one
    // user's compiled data is never served from cache to another.
    user?.uid && id ? [`getData::${user.uid}::${id}`, { user, id }] : null,
    ([, params]: [string, { user: any; id: string }]) => fetch(params),
    { onErrorRetry: dataErrorRetry(retryInterval) },
  );
}
