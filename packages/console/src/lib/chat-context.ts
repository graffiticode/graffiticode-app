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
//   about this task, or when /data answered a failure: an error envelope, a
//   refused or lost compile, a usage-limit refusal, or a run with blocking
//   diagnostics (an interpreter's failed fetch is a 200 `{data: null, errors}`,
//   and its diagnostics stay out of the Code marks, so `blocked` misses it).
//   A result with only warnings is sent.
import type { ModelChange } from "../components/ModelPanel";
import { isBlocking } from "@graffiticode-app/core/lib/compile-problems";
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

// A diagnostic, as the api's envelopes carry them: an object with a message.
// A program's own data may have a field called `errors`; strings or numbers
// in it are not diagnostics.
const isDiagnostic = (d: unknown): d is { message: string; severity?: unknown } => isObject(d) && typeof d.message === "string";

/** A /data result that is not the program's output: refused, lost, over a limit, or blocked by its diagnostics. */
export function isFailedRuntimeData(v: unknown): boolean {
  if (isErrorData(v)) return true;
  if (!isObject(v)) return false;
  if (v.refused === true || v.responseLost === true || v.usageLimitReached === true) return true;
  return Array.isArray(v.errors) && v.errors.some(d => isDiagnostic(d) && isBlocking(d));
}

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
  if (runtimeData === undefined || runtimeData === null || isFailedRuntimeData(runtimeData)) return null;
  return { data: runtimeData, origin: "runtime" };
}

/**
 * What a data model may weigh before it stops travelling with the request.
 *
 * The server renders at most 6KB of it into the prompt, so a cap a little above
 * that loses nothing it would have used — while keeping a large compiled item
 * (a Learnosity record runs to tens of KB) from padding every generation request
 * toward the API route's 1MB body limit, where it would fail the generation
 * outright rather than merely decorate it. Context worth having here is the kind
 * the SOURCE cannot carry, and that kind is small.
 */
export const MAX_CURRENT_DATA_CHARS = 8000;

/**
 * What an edit request carries as currentData: any JSON value the chat was given,
 * scalars included (42, 0, false and "" are values, not absence), serialized
 * for transport (the schema has no JSON scalar). null on a fresh create (no
 * current code for it to describe), for null or undefined, for anything that
 * does not serialize, and past MAX_CURRENT_DATA_CHARS.
 */
export function currentDataJsonOf(currentSrc: unknown, currentData: unknown): string | null {
  if (!currentSrc || currentData === null || currentData === undefined) return null;
  let serialized: unknown;
  try {
    serialized = JSON.stringify(currentData);
  } catch {
    return null;
  }
  return typeof serialized === "string" && serialized.length <= MAX_CURRENT_DATA_CHARS ? serialized : null;
}
