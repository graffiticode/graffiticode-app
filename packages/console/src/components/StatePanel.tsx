import { useState } from "react";
import { Form } from "@graffiticode/l0012";
import { viewOfSnapshot, type ReportedDiagnostic, type SnapshotState, type V2View } from "../lib/preview-snapshot";

// The preview's State tab: presentation only. It shows what the form in the
// preview reported (lib/preview-snapshot), never the compiled model, and
// claims nothing the bridge doesn't say: under protocol v1 the form reports
// neither load success nor failure, and its first report is an empty value
// posted before its load. A form on protocol v2 reports both, and the outcome
// of each edit's compile; "accepted" means a compile accepted it, never that
// it was stored.
export const STATE_TEXT = {
  verifying: "Verifying the form's origin…",
  unverified: "State unavailable: the form's origin couldn't be verified.",
  waiting: "No data reported by the form yet.",
  reportedNote: "Reported by the form. May include unsaved edits. This form doesn't report whether its data loaded or failed.",
} as const;

// Protocol v2 (PR A3).
export const STATE_V2_TEXT = {
  loading: "The form is loading its data…",
  loadFailed: "The form couldn't load its data.",
  loadDiagnostics: "No accepted data: the initial load had blocking errors.",
  loaded: "Loaded by the form.",
  loadedEmpty: "Loaded by the form: the value is empty.",
  accepted: (n: number) => `Edit #${n} accepted by the compiler.`,
  pending: (n: number) => `Pending edit #${n} (not yet accepted)`,
  rejectedHeadline: (n: number) => `Edit #${n} was not accepted.`,
  rejected: (n: number) => `Rejected edit #${n}`,
  lastAccepted: (n: number) => (n === 0 ? "Last accepted: the initial load" : `Last accepted: edit #${n}`),
  earlier: "Earlier data",
  lastAcceptedEarlier: "Last accepted (earlier data)",
  noAcceptedYet: "No data has been accepted yet.",
} as const;

const isEmptyValue = (v: unknown) =>
  v === null || v === undefined || (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0);

function DataBlock({ data }: { data: unknown }) {
  return isStructured(data) ? (
    <Form state={{ apply: () => {}, data }} />
  ) : (
    // An empty or scalar value is shown as reported, not as "empty data".
    <pre className="font-mono text-xs text-gray-700" data-state-raw>
      {JSON.stringify(data) ?? "undefined"}
    </pre>
  );
}

function Diagnostics({ errors }: { errors: ReportedDiagnostic[] }) {
  if (errors.length === 0) return null;
  return (
    <ul className="mt-1 space-y-0.5 font-mono text-xs text-red-700" data-state-diagnostics>
      {errors.map((e, i) => (
        <li key={i}>
          {e.from !== undefined && e.from >= 0 ? `[${e.from}–${e.to ?? e.from}] ` : ""}
          {e.severity && e.severity !== "error" ? `${e.severity}: ` : ""}
          {e.message}
        </li>
      ))}
    </ul>
  );
}

function headlineOf(view: V2View): string {
  switch (view.headline) {
    case "loading":
      return STATE_V2_TEXT.loading;
    case "load-failed":
      return STATE_V2_TEXT.loadFailed;
    case "load-diagnostics":
      return STATE_V2_TEXT.loadDiagnostics;
    case "loaded":
      return isEmptyValue(view.accepted?.data) ? STATE_V2_TEXT.loadedEmpty : STATE_V2_TEXT.loaded;
    case "accepted":
      return STATE_V2_TEXT.accepted(view.accepted!.editSeq);
    case "pending":
      return STATE_V2_TEXT.pending(view.edit!.editSeq);
    case "rejected":
      return STATE_V2_TEXT.rejectedHeadline(view.edit!.editSeq);
  }
}

// The data Copy JSON copies: what State shows first.
const primaryData = (view: V2View): { data: unknown } | null =>
  view.edit ? { data: view.edit.data } : view.accepted ? { data: view.accepted.data } : null;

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

  const copyData = async (data: unknown) => {
    // The snapshot itself, serialized: not whatever text the viewer rendered.
    await writeText(JSON.stringify(data, null, 2) ?? "undefined");
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const copyButton = (data: unknown) => (
    <button
      type="button"
      onClick={() => copyData(data)}
      className={copied ? "whitespace-nowrap font-semibold text-green-600" : "whitespace-nowrap font-light text-gray-500 hover:font-semibold hover:text-gray-700"}
    >
      {copied ? "Copied!" : "Copy JSON"}
    </button>
  );

  if (view.status === "verifying") return status(STATE_TEXT.verifying);
  if (view.status === "unverified") return status(STATE_TEXT.unverified, view.reason);

  const expired = view.expiredAt && (
    <p className="text-amber-700" data-state-expired>
      Presentation expired at {view.expiredAt}.
    </p>
  );
  if (view.status === "v2") {
    const primary = primaryData(view);
    const acceptedLabel = view.accepted
      ? view.headline === "load-failed" || view.headline === "loading"
        ? STATE_V2_TEXT.earlier
        : view.headline === "rejected"
          ? STATE_V2_TEXT.lastAcceptedEarlier
          : view.accepted.earlier
            ? STATE_V2_TEXT.lastAccepted(view.accepted.editSeq)
            : null
      : null;
    return (
      <div className="h-full overflow-auto bg-white" data-state-status="v2" data-state-headline={view.headline}>
        <div className="flex items-start justify-between gap-2 border-b border-gray-100 px-4 py-2 text-xs text-gray-500">
          <div>
            <p className="font-medium text-gray-700" data-state-headline-text>
              {headlineOf(view)}
            </p>
            {view.reason && (
              <p className="mt-1 font-mono text-red-700" data-state-reason>
                {view.reason}
              </p>
            )}
            {view.errors && <Diagnostics errors={view.errors} />}
            {view.noAcceptedData && view.headline !== "load-diagnostics" && (
              <p className="mt-1" data-state-no-accepted>
                {STATE_V2_TEXT.loadDiagnostics}
              </p>
            )}
            {expired}
          </div>
          {primary && copyButton(primary.data)}
        </div>
        {view.edit && (
          <section className="border-b border-gray-100 p-4" data-state-edit={view.edit.label}>
            <p className="mb-2 text-xs font-medium text-gray-600">
              {view.edit.label === "pending" ? STATE_V2_TEXT.pending(view.edit.editSeq) : STATE_V2_TEXT.rejected(view.edit.editSeq)}
            </p>
            <DataBlock data={view.edit.data} />
          </section>
        )}
        {view.accepted ? (
          <section className="p-4" data-state-accepted={view.accepted.editSeq}>
            {acceptedLabel && <p className="mb-2 text-xs font-medium text-gray-600">{acceptedLabel}</p>}
            {!view.accepted.earlier && <Diagnostics errors={view.accepted.errors} />}
            <DataBlock data={view.accepted.data} />
          </section>
        ) : (
          view.edit &&
          !view.noAcceptedData && (
            <p className="p-4 text-xs text-gray-500" data-state-no-accepted>
              {STATE_V2_TEXT.noAcceptedYet}
            </p>
          )
        )}
      </div>
    );
  }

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
        {copyButton(view.data)}
      </div>
      <div className="p-4">
        <DataBlock data={view.data} />
      </div>
    </div>
  );
}
