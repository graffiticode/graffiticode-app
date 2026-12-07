// A stand-in for @graffiticode/auth-react in mounted tests (see auth-loader.mjs):
// the signed-in user is whatever the test sets, and changing it re-renders.
import { useSyncExternalStore } from "react";

type FakeUser = { uid: string; email: null; displayName: null; photoURL: null; getToken: () => Promise<string> };
let current: FakeUser | null = null;
const listeners = new Set<() => void>();

export function setFakeUser(uid: string | null) {
  current = uid ? { uid, email: null, displayName: null, photoURL: null, getToken: async () => `token-${uid}` } : null;
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export default function useGraffiticodeAuth() {
  const user = useSyncExternalStore(subscribe, () => current);
  return { loading: false, user, signOut: () => setFakeUser(null) };
}
export const useGraffiticodeAuthFake = useGraffiticodeAuth;
export function useToken() {
  const user = useSyncExternalStore(subscribe, () => current);
  return { data: user ? `token-${user.uid}` : undefined };
}
