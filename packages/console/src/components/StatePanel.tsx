import { useState } from "react";
import { Form } from "@graffiticode/l0012";
import { viewOfSnapshot, type SnapshotState } from "../lib/preview-snapshot";

// The preview's State tab: presentation only. It shows what the form in the
// preview reported (lib/preview-snapshot), never the compiled model, and
// claims nothing the bridge doesn't say: under protocol v1 the form reports
// neither load success nor failure, and its first report is an empty value
// posted before its load.
export const STATE_TEXT = {
  verifying: "Verifying the form's origin…",
  unverified: "State unavailable: the form's origin couldn't be verified.",
  waiting: "No data reported by the form yet.",
  reportedNote: "Reported by the form. May include unsaved edits. This form doesn't report whether its data loaded or failed.",
} as const;

const isStructured = (v: unknown) => typeof v === "object" && v !== null && Object.keys(v as object).length > 0;

const timeOf = (ms: number) => new Date(ms).toLocaleTimeString();

export function StatePanel({
  snapshot,
  // Tests only.
  writeText = (text: string) => navigator.clipboard.writeText(text),
}: {
  snapshot: SnapshotState;
  writeText?: (text: string) => Promise<void>;
}) {
  const view = viewOfSnapshot(snapshot);
  const [copied, setCopied] = useState(false);

  const status = (text: string, extra?: string) => (
    <div className="flex h-full flex-col items-center justify-center p-8 text-center text-sm text-gray-500" data-state-status={view.status}>
      <p>{text}</p>
      {extra && <p className="mt-2 font-mono text-xs text-gray-400">{extra}</p>}
    </div>
  );

  if (view.status === "verifying") return status(STATE_TEXT.verifying);
  if (view.status === "unverified") return status(STATE_TEXT.unverified, view.reason);

  const expired = view.expiredAt && (
    <p className="text-amber-700" data-state-expired>
      Presentation expired at {view.expiredAt}.
    </p>
  );
  if (view.status === "waiting") {
    return (
      <div className="h-full bg-white" data-state-status="waiting">
        <div className="flex h-full flex-col items-center justify-center p-8 text-center text-sm text-gray-500">
          <p>{STATE_TEXT.waiting}</p>
          {expired}
        </div>
      </div>
    );
  }

  const copy = async () => {
    // The snapshot itself, serialized: not whatever text the viewer rendered.
    await writeText(JSON.stringify(view.data, null, 2) ?? "undefined");
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="h-full overflow-auto bg-white" data-state-status="reported">
      <div className="flex items-start justify-between gap-2 border-b border-gray-100 px-4 py-2 text-xs text-gray-500">
        <div>
          <p>{STATE_TEXT.reportedNote}</p>
          <p className="mt-1 text-gray-400">
            Report #{view.seq} at {timeOf(view.receivedAt)}
          </p>
          {expired}
        </div>
        <button
          type="button"
          onClick={copy}
          className={copied ? "whitespace-nowrap font-semibold text-green-600" : "whitespace-nowrap font-light text-gray-500 hover:font-semibold hover:text-gray-700"}
        >
          {copied ? "Copied!" : "Copy JSON"}
        </button>
      </div>
      <div className="p-4">
        {isStructured(view.data) ? (
          <Form state={{ apply: () => {}, data: view.data }} />
        ) : (
          // An empty or scalar value is shown as reported, not as "empty data".
          <pre className="font-mono text-xs text-gray-700" data-state-raw>
            {JSON.stringify(view.data) ?? "undefined"}
          </pre>
        )}
      </div>
    </div>
  );
}
