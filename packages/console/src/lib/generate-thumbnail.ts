// Generate (or refresh) the gallery thumbnail for an item by driving the L0013 "screenshot"
// dialect: build a `snap item "<id>" {}` program, post it as a task, attach it to a real L0013
// item named after the source id (so the user can open and refine it later), then run the task
// as a command (api POST /command, C5d D3): the headless render, and Broker's publish of
// <id>.png to the thumbnails bucket.
//
// One request is one idempotency key (lib/snap-command.ts), reused for every retry of it, so a
// retry never captures twice. A click while a capture of the same item is in flight joins it. A
// request that ended with its outcome unknown (unanswered, timed out, still pending) is kept, with
// its task and key, and the next click resumes it instead of starting another command.
//
// Reuses an existing L0013 entry named after the item when one is present, so repeated runs
// refine in place rather than piling up duplicates.
import { parse, postTask, createItem, updateItem, loadItems } from "../utils/swr/fetchers";
import { getApiCommand, postApiCommand } from "@graffiticode-app/core/lib/api";
import { beginThumbnailJob, endThumbnailJob } from "./thumbnail-jobs";
import { browserCaptureStore, captureOnce, captureWithResume, runSnapCommand, snapCommandKey } from "./snap-command";

const SNAP_LANG = "0013";
const captures = browserCaptureStore();

// The L0013 source that snaps an item with the default (content-aware) crop. The trailing `..`
// terminates the statement, per the dialect grammar.
const snapSrc = (itemId: string) => `snap item "${itemId}" {}..`;

export async function generateThumbnail({ user, itemId }: { user: any; itemId: string }) {
  if (!user || !itemId) return null;
  return captureOnce(itemId, async () => {
    beginThumbnailJob(itemId);
    try {
      return await captureWithResume(`${user.uid}:${itemId}`, {
        store: captures,
        prepare: async () => {
          // Parse the snap program to an AST, then post it as the L0013 task.
          const parsed = await parse({ user, lang: SNAP_LANG, src: snapSrc(itemId) });
          if (parsed?.errors?.length) {
            throw new Error(parsed.errors.map((e: any) => e.message).join("; "));
          }
          const taskId = await postTask({ user, lang: SNAP_LANG, code: parsed.code });
          if (!taskId) throw new Error("snap task post returned no id");

          // Find-or-create the L0013 item named after the source item id.
          const existing = await loadItems({ user, lang: SNAP_LANG, mark: null, client: "console" });
          const prior = (existing || []).find((it: any) => it.name === itemId);
          if (prior) await updateItem({ user, id: prior.id, taskId });
          else await createItem({ user, lang: SNAP_LANG, name: itemId, taskId, client: "console" });

          return { taskId, key: snapCommandKey(itemId, crypto.randomUUID()) };
        },
        // The capture, as a command under this request's one key. ~10s.
        run: ({ taskId, key, commandId }, onCommand) => runSnapCommand(key, {
          send: async (k, signal) => postApiCommand({ accessToken: await user.getToken(), id: taskId, idempotencyKey: k, signal }),
          read: async (statusUrl, signal) => getApiCommand({ accessToken: await user.getToken(), statusUrl, signal }),
          onCommand,
          expectCommandId: commandId ?? null,
        }),
      });
    } finally {
      endThumbnailJob(itemId);
    }
  });
}
