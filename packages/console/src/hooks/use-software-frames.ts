// L0189 R1 slice 5: mounts the frame host (lib/software-frames-host.ts) for an
// L0189 item in the console's preview, and polls it every 3 s while the page is
// visible, so the form's Synchronization panel follows the plugin's
// acknowledgments. Null for any other language: FormIFrame then handles no
// frame messages at all.
import { useEffect, useRef, useState } from "react";
import { createFramesHost, type FramesHost } from "../lib/software-frames-host";
import { getSoftwareFrame, loadSoftwareAcceptance, loadSoftwareFrames, setSoftwareFrameSettings } from "../utils/swr/fetchers";

export const FRAMES_POLL_MS = 3000;
const isL0189 = (lang: unknown) => String(lang ?? "").replace(/^L/i, "").padStart(4, "0") === "0189";

export function useSoftwareFrames({ user, lang, itemId, taskId, writable }: {
  user: any;
  lang: unknown;
  itemId: string | null | undefined;
  taskId: string | null | undefined;
  writable: boolean;
}): FramesHost | null {
  const enabled = !!user && isL0189(lang) && !!itemId;
  const userRef = useRef(user);
  userRef.current = user;
  const [host, setHost] = useState<FramesHost | null>(null);
  useEffect(() => {
    if (!enabled) { setHost(null); return; }
    const api = {
      frames: (i: string) => loadSoftwareFrames({ user: userRef.current, itemId: i }),
      acceptance: (i: string) => loadSoftwareAcceptance({ user: userRef.current, itemId: i }),
      display: (i: string, f: string) => getSoftwareFrame({ user: userRef.current, itemId: i, frameId: f }),
      settings: (i: string, f: string, s: Record<string, unknown>) => setSoftwareFrameSettings({ user: userRef.current, itemId: i, frameId: f, settings: s }),
    };
    const h = createFramesHost({ api, itemId: itemId as string, taskId: taskId ?? null, writable });
    setHost(h);
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void h.tick();
    }, FRAMES_POLL_MS);
    return () => { clearInterval(timer); h.dispose(); };
    // A new host per user; item, task and writability changes go through setItem.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, user?.uid]);
  useEffect(() => {
    if (host && itemId) host.setItem({ itemId, taskId: taskId ?? null, writable });
  }, [host, itemId, taskId, writable]);
  return host;
}
