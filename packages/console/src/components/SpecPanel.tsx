import React, { useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { getSpec } from '../utils/swr/fetchers';
import type { ModelIdentity } from './ModelPanel';

/**
 * How long an item must stay selected before its spec is requested.
 *
 * Arriving on an item is not the same as wanting its spec. The tab choice persists in
 * localStorage, so scrolling the item list with Spec open used to fire one request per item passed
 * — and a request is a MODEL CALL on a cache miss (L0177 runs spec-gen on Sonnet against a ~30KB
 * instructions.md, ~$0.05 an item), silently, with nothing in the UI to suggest arriving spent
 * anything. Six items of scrolling did exactly that.
 *
 * 750ms is above a scroll-past and below deliberate reading. The cost is that a CACHED spec also
 * waits, since the client cannot know it is cached without asking — a fixed delay on the hit path
 * in exchange for not generating on the miss path, which is the trade worth making when one side
 * costs milliseconds and the other costs money.
 */
const SETTLE_MS = 750;

/** What the panel says when there is no spec to show. */
export const SPEC_TEXT = {
  noTask: "No spec available — compile the item first.",
  unavailable: "Spec isn't available for this language yet.",
  compileFailed: "No spec: the program has blocking errors.",
  failed: "The spec couldn't be made. Try again in a moment.",
} as const;

/**
 * The spec's client cache key (plan PR D, R6): the audience, the item, the task, and the compiler
 * model's digest and revision — the same identity the server's cache entry is valid for. A new
 * compiler revision for the same task therefore refetches while the panel is mounted, and a
 * runtime-only change (an L0185 refresh) moves none of it. Null until the Model tab's inspection
 * for this task and audience has arrived, and for a language with no model to write a spec from.
 */
export function specKeyFor({ uid, id, taskId, identity }: {
  uid: string | null | undefined;
  id: string | null | undefined;
  taskId: string | null | undefined;
  identity: ModelIdentity | null | undefined;
}): string | null {
  if (!uid || !id || !taskId || !identity) return null;
  if (identity.audience !== uid || identity.taskId !== taskId || !identity.available) return null;
  return `getSpec::${uid}::${id}::${taskId}::${identity.digest}::${identity.revision}`;
}

/** What a failed spec request says, from the error's typed extensions (never its message). */
export function specErrorText(error: any): string {
  const ext = error?.response?.errors?.[0]?.extensions;
  if (ext?.code === "spec_unavailable") return ext.reason ? `${SPEC_TEXT.unavailable} (${ext.reason})` : SPEC_TEXT.unavailable;
  if (ext?.code === "spec_compile_failed") return SPEC_TEXT.compileFailed;
  if (ext?.code === "conflict") return SPEC_TEXT.noTask;
  return SPEC_TEXT.failed;
}

/**
 * `onLoaded` hands the RAW markdown up to the editor, which owns the Copy All button.
 *
 * Raw, not the rendered DOM: a spec is written to be pasted into another language's create_item
 * (or an agent's context), and for a dialect whose spec is a developer recipe the headings and
 * numbered verification steps are load-bearing structure. Copying the rendered text would flatten
 * exactly the part that makes it followable.
 *
 * `identity` is the Model tab's inspection of this task (plan PR D): the spec is written from that
 * model, so the panel waits for it, keys on it, and asks for nothing when there is no model.
 */
export function SpecPanel({ id, user, taskId, identity, onLoaded, fetchSpec = getSpec, settleMs = SETTLE_MS }: any) {
  // What is being described is the (item, task, model) triple, not the item: the taskId is what
  // makes the client's cache identity match the server's (editing an item used to keep showing
  // the PREVIOUS code's spec, with revalidateOnFocus off, until a full reload), and the model's
  // digest and revision follow a compiler release that changes what the same task compiles to.
  const target = specKeyFor({ uid: user?.uid, id, taskId, identity });
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    if (!target) { setSettled(null); return; }
    // Keyed on the whole identity, so a debounced re-post while typing restarts the wait instead
    // of firing a generation per keystroke — the cost here is a model call, not just a fetch.
    const timer = setTimeout(() => setSettled(target), settleMs);
    return () => clearTimeout(timer);
  }, [target, settleMs]);

  const ready = Boolean(user && target && settled === target);
  const { data: spec, error, isLoading } = useSWR(
    ready ? [target, { user, id }] : null,
    ([_, params]) => fetchSpec(params),
    { revalidateOnFocus: false }
  );

  const remarkPlugins = useMemo(() => [remarkGfm], []);

  // Publish on every transition, including back to empty: the button must disappear while a
  // different item is settling or loading rather than stay live over the previous item's text.
  const text = (ready && !isLoading && !error && spec?.spec) || "";
  useEffect(() => { onLoaded?.(text); }, [text, onLoaded]);

  // An item with no task has nothing to describe, and it never will until it compiles — so say so
  // rather than spinning.
  if (id && !taskId) {
    return <div className="p-4 text-sm text-gray-500" data-spec-status="no-task">{SPEC_TEXT.noTask}</div>;
  }

  // The language has no model to write a spec from: said without asking the server (whose answer
  // would be the same refusal, plan S2).
  const thisModel = identity && user?.uid && identity.audience === user.uid && identity.taskId === taskId ? identity : null;
  if (thisModel && !thisModel.available) {
    const reason = thisModel.reason ? ` (${thisModel.reason})` : "";
    return <div className="p-4 text-sm text-gray-500" data-spec-status="unavailable">{SPEC_TEXT.unavailable}{reason}</div>;
  }

  // One spinner for every wait — the model's identity, the settle delay, the request — but it
  // turns BACKWARDS until the request actually goes out, and flips forward the moment it does.
  // Same shape, same place, no label — the only thing that changes is direction, which reads as
  // "something just started" without claiming a word for it. `animationDirection: reverse` reuses
  // Tailwind's existing `animate-spin` keyframes, so this needs no config and cannot drift from
  // the forward state's timing.
  if (!ready || isLoading) {
    const settling = !ready;
    return (
      <div className="flex items-center justify-center h-full p-8" data-spec-status={settling ? "settling" : "loading"}>
        <div
          className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900"
          style={settling ? { animationDirection: "reverse" } : undefined}
        />
      </div>
    );
  }

  if (error) {
    return <div className="p-4 text-sm text-gray-500" data-spec-status="error">{specErrorText(error)}</div>;
  }

  if (!spec || !spec.spec) {
    return <div className="h-full bg-white" />;
  }

  return (
    <div className="h-full bg-white" data-spec-status="loaded">
      <div className="prose prose-sm prose-blue max-w-none p-4">
        <ReactMarkdown remarkPlugins={remarkPlugins}>
          {spec.spec}
        </ReactMarkdown>
      </div>
    </div>
  );
}
