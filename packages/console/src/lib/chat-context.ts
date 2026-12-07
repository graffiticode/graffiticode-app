// What the editor's chat is told the current code compiles to (console plan,
// chat context): the <CURRENT_DATA> block of an edit's prompt, labelled with
// where it came from.
//
// - A VALUE model (the Model tab's inspection, for this task and audience) is
//   what the code compiles to for any input: sent as "model".
// - Otherwise the item's /data result: for an interpreter language, what it
//   produced when it last ran (L0182's fetched survey lives only there). Sent
//   as "runtime". A plan model is never sent: it is the program, which the
//   prompt already has as source.
// - Nothing while the program has blocking errors, or before anything is known
//   about this task, or when /data answered an error.
import type { ModelChange } from "../components/ModelPanel";
import { inspectionFor } from "./editor-diagnostics";

export type ChatDataOrigin = "model" | "runtime";
export type ChatData = { data: unknown; origin: ChatDataOrigin } | null;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const isValueModel = (model: unknown): model is { kind: "value"; value: unknown } =>
  isObject(model) && model.kind === "value" && "value" in model;
export const isPlanModel = (model: unknown): boolean => isObject(model) && model.kind === "plan";

// An api error envelope, bare or as a result's `data` (core revise.ts isErrorDataPayload).
const isErrorEnvelope = (v: unknown) => isObject(v) && v.status === "error" && isObject(v.error) && typeof v.error.code === "number";
const isErrorData = (v: unknown) => isErrorEnvelope(v) || (isObject(v) && isErrorEnvelope(v.data));

/** Whether the chat needs the item's /data result: no value model to send instead. */
export function needsRuntimeData({ taskId, audience, inspection }: {
  taskId: string | null | undefined;
  audience: string | null | undefined;
  inspection: ModelChange | null;
}): boolean {
  const current = inspectionFor({ inspection, taskId, audience });
  return !!current && !(current.identity.available && isValueModel(current.model));
}

export function chatDataFor({ taskId, audience, inspection, runtimeData, blocked }: {
  taskId: string | null | undefined;
  audience: string | null | undefined;
  inspection: ModelChange | null;
  /** The item's /data result for this task; undefined until it has arrived. */
  runtimeData: unknown;
  blocked: boolean;
}): ChatData {
  if (blocked) return null;
  const current = inspectionFor({ inspection, taskId, audience });
  if (!current) return null;
  if (current.identity.available && isValueModel(current.model)) return { data: current.model.value, origin: "model" };
  if (runtimeData === undefined || runtimeData === null || isErrorData(runtimeData)) return null;
  return { data: runtimeData, origin: "runtime" };
}
