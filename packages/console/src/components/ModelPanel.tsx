// The editor's Model tab (plan PR C): one stage of the item's chain as its
// compiler models it, never its data. A stage whose language has no model to
// inspect says so; it never falls back to /data. A request that failed is
// said in the banner, as the Data tab did (error handling 3d); diagnostics
// are an answer, listed here and reported to the editor for the Code marks.
import React, { useEffect, forwardRef } from "react";
import { requestFailureOf, type Diagnostic, type RequestFailure } from "@graffiticode-app/core/lib/compile-problems";
import { Form } from "@graffiticode/l0012";
import { ProblemBanner } from "./ProblemBanner";
import { useItemModel } from "../hooks/use-item-model";
import type { ModelInspectionResult } from "../lib/model-inspection";

// Which inspection a change describes: whom it was read for (the signed-in
// audience, whose access and overrides decided it), the chain and stage it
// was read for, and enough to key anything derived from it (Spec, PR D) on.
export type ModelIdentity = {
  audience: string;
  taskId: string;
  stage: number;
  available: boolean;
  /** Why there is no model, when `available` is false (e.g. model-inspection-unsupported). */
  reason: string | null;
  lang: string | null;
  kind: string | null;
  revision: string | null;
  digest: string | null;
};

export type ModelChange = {
  model: unknown;
  diagnostics: Diagnostic[];
  identity: ModelIdentity;
};

export const MODEL_TEXT = {
  unavailable: "Model inspection isn't available for this language yet.",
  noModel: "No model: the program has blocking errors.",
  diagnostics: "Diagnostics",
} as const;

export const identityOf = (audience: string, id: string, r: ModelInspectionResult): ModelIdentity => ({
  audience,
  taskId: id,
  stage: r.stage,
  available: r.available,
  reason: r.reason ?? null,
  lang: r.lang,
  kind: r.kind,
  revision: r.revision,
  digest: r.digest,
});

// "L0185 · stage 2 of 2 · plan · r1": what this is a model of.
export const headerOf = (r: ModelInspectionResult): string =>
  [r.lang, `stage ${r.stage + 1} of ${r.stageCount}`, r.kind, r.revision].filter(Boolean).join(" · ");

export const ModelPanel = forwardRef(function ModelPanel({
  id,
  user,
  stage = 0,
  onModelChange,
  onRequestFailure,
  // Tests only: the fetch and the automatic-retry interval.
  fetchModel,
  retryInterval,
}: {
  id: string | null | undefined;
  user: any;
  stage?: number;
  onModelChange?: (change: ModelChange) => void;
  onRequestFailure?: (failure: RequestFailure | null, retry: () => void) => void;
  fetchModel?: (params: { user: any; id: string; stage: number }) => Promise<ModelInspectionResult>;
  retryInterval?: number;
}, ref: any) {
  const { data: inspection, error, isLoading, mutate } = useItemModel(
    { user, id, stage },
    { ...(fetchModel ? { fetch: fetchModel } : {}), ...(retryInterval ? { retryInterval } : {}) },
  );

  const requestFailure: RequestFailure | null = error ? requestFailureOf(error) : null;
  const retry = React.useCallback(() => { mutate(); }, [mutate]);
  useEffect(() => {
    onRequestFailure?.(requestFailure, retry);
  }, [error]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reported only for the chain it was read for: SWR keeps the previous key's
  // answer while a new one loads, and that answer is about another program.
  const current = inspection && id && inspection.taskId === id && inspection.stage === stage ? inspection : null;
  useEffect(() => {
    if (current && id && user?.uid) onModelChange?.({ model: current.model, diagnostics: current.diagnostics, identity: identityOf(user.uid, id, current) });
  }, [current]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading && !current) {
    return (
      <div className="flex items-center justify-center h-full p-8">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900"></div>
      </div>
    );
  }

  const banner = <ProblemBanner requestFailure={requestFailure} showingEarlierData={!!current} onRetry={retry} />;
  if (!current) return <div className="h-full bg-white">{banner}</div>;

  const hasModel = current.model !== null && current.model !== undefined;
  return (
    <div className="h-full bg-white" data-model-panel="">
      {banner}
      <div className="px-4 pt-3 text-xs text-gray-500" data-model-header="">{headerOf(current)}</div>
      {!current.available ? (
        <div className="p-4 text-sm text-gray-700" data-model-unavailable="">
          {MODEL_TEXT.unavailable}
          {current.reason ? <span className="ml-1 text-gray-500">({current.reason})</span> : null}
        </div>
      ) : (
        <>
          {current.diagnostics.length > 0 && (
            <div className="px-4 pt-3" data-model-diagnostics="">
              <div className="text-xs font-semibold text-gray-700">{MODEL_TEXT.diagnostics}</div>
              <ul className="mt-1 space-y-1 text-xs">
                {current.diagnostics.map((d, i) => (
                  <li key={i} className={d.severity === "warning" || d.severity === "info" ? "text-amber-700" : "text-red-700"}>
                    {d.from >= 0 ? `[${d.from}–${d.to}] ` : ""}{d.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {hasModel ? (
            <div ref={ref} className="p-4">
              <Form state={{ apply: () => {}, data: current.model }} />
            </div>
          ) : (
            <div className="p-4 text-sm text-gray-700" data-model-none="">{MODEL_TEXT.noModel}</div>
          )}
        </>
      )}
    </div>
  );
});
