import useSWR from "swr";
import useGraffiticodeAuth from "@graffiticode/auth-react";
import { loadUnviewedLangs } from "../utils/swr/fetchers";

// The languages that have an item whose current content reached it from outside the
// console and hasn't been shown here yet (core/src/unviewed.ts). Drives the dot on the
// nav bar's Items link and on each language in the language selector.
//
// One SWR key for every consumer, so the nav bar and the selector share one request. It
// polls at the items list's interval, and the gallery revalidates it after each
// acknowledgement (unviewedLangsKey).

export const unviewedLangsKey = (uid: string | null | undefined) => (uid ? `unviewed-langs-${uid}` : null);

// "L175", "0175" and 175 all name language 0175.
export const normalizeLangKey = (raw: unknown): string | null => {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/^L/i, "").trim();
  return s ? s.padStart(4, "0") : null;
};

const EMPTY = new Set<string>();

export function useUnviewedLangs(): Set<string> {
  const { user } = useGraffiticodeAuth();
  const { data } = useSWR(unviewedLangsKey(user?.uid), () => loadUnviewedLangs({ user }), {
    refreshInterval: 8000,
    revalidateOnFocus: true,
    // A failed poll keeps the last answer rather than clearing the dots.
    keepPreviousData: true,
  });
  if (!data) return EMPTY;
  return new Set(data.map(normalizeLangKey).filter((l): l is string => l !== null));
}
