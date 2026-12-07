// One stage of an item's compiler model, as the Model tab reads it (plan PR C).
//
// Keyed by the signed-in audience: authorization and language overrides are
// per user, so one user's model is never served from cache to another. With
// no signed-in user there is no key, so nothing is fetched or served.
// Automatic retries follow the failure's recovery, as useItemData's do.
import { useEffect, useRef } from "react";
import useSWR, { useSWRConfig } from "swr";
import { getModel } from "../utils/swr/fetchers";
import type { ModelInspectionResult } from "../lib/model-inspection";
import { dataErrorRetry, RETRY_INTERVAL_MS } from "./use-item-data";

type ModelParams = { user: any; id: string; stage: number };

const MODEL_KEY_PREFIX = "getModel::";

export const modelKey = ({ user, id, stage = 0 }: { user: any; id: string | null | undefined; stage?: number }) =>
  user?.uid && id ? [`${MODEL_KEY_PREFIX}${user.uid}::${id}::${stage}`, { user, id, stage }] as const : null;

// Whether an SWR key is one of `uid`'s model entries.
export const isModelKeyOf = (uid: string) => (key: unknown) =>
  Array.isArray(key) && typeof key[0] === "string" && key[0].startsWith(`${MODEL_KEY_PREFIX}${uid}::`);

export function useItemModel(
  { user, id, stage = 0 }: { user: any; id: string | null | undefined; stage?: number },
  { fetch = getModel, retryInterval = RETRY_INTERVAL_MS }: { fetch?: (params: ModelParams) => Promise<ModelInspectionResult>; retryInterval?: number } = {},
) {
  return useSWR(
    modelKey({ user, id, stage }),
    ([, params]: readonly [string, ModelParams]) => fetch(params),
    { onErrorRetry: dataErrorRetry(retryInterval) },
  );
}

// When the signed-in user changes (signing out, or switching accounts), the
// previous user's model entries are dropped from the cache, not revalidated.
export function useDropModelsOnUserChange(uid: string | null | undefined) {
  const { mutate } = useSWRConfig();
  const previous = useRef(uid);
  useEffect(() => {
    const before = previous.current;
    previous.current = uid;
    if (before && before !== uid) mutate(isModelKeyOf(before), undefined, { revalidate: false });
  }, [uid, mutate]);
}
