// Error handling 3d: what can't be shown as a mark in the code. A compile's
// diagnostics without a position (often the only one there is: a lost or
// refused compile), and a data request that failed, said explicitly even
// while the data loaded before it is still on screen. Each one's next step
// comes from its recovery; Retry only where the recovery allows it.
import React from "react";
import { isBlocking, nextStepOf, type Diagnostic, type RequestFailure } from "@graffiticode-app/core/lib/compile-problems";

export function ProblemBanner({
  diagnostics = [],
  requestFailure = null,
  showingEarlierData = false,
  onRetry,
}: {
  diagnostics?: Diagnostic[];
  requestFailure?: RequestFailure | null;
  showingEarlierData?: boolean;
  onRetry?: () => void;
}) {
  if (diagnostics.length === 0 && !requestFailure) return null;
  return (
    <div className="flex flex-col gap-2 p-2" data-testid="problem-banner">
      {requestFailure && (
        <div role="alert" className="rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
          <div>
            <span className="font-medium">The latest data couldn&apos;t be loaded.</span>{" "}
            {requestFailure.message}
          </div>
          {showingEarlierData && <div className="mt-1 text-red-700">Showing the data loaded before; it may be out of date.</div>}
          {(requestFailure.next || (requestFailure.canRetry && onRetry)) && (
            <div className="mt-1 flex items-center gap-3">
              {requestFailure.next && <span>{requestFailure.next}</span>}
              {requestFailure.canRetry && onRetry && (
                <button type="button" onClick={onRetry} className="rounded bg-white px-2 py-0.5 text-red-800 ring-1 ring-red-300 hover:bg-red-100">
                  Retry
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {diagnostics.map((d, i) => {
        const blocking = isBlocking(d);
        const next = nextStepOf(d.recovery).text;
        return (
          <div
            key={i}
            role={blocking ? "alert" : "status"}
            className={blocking
              ? "rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800"
              : "rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"}
          >
            <div>{d.message}</div>
            {next && <div className="mt-1">{next}</div>}
          </div>
        );
      })}
    </div>
  );
}
