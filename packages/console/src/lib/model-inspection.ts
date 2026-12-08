// One stage's compiler model over GraphQL (console Model tab, plan PR C).
//
// The schema has no JSON scalar (`data` and `itemData` return JSON text), so
// the two open-ended payloads travel the same way: `modelJson` is
// JSON.stringify(model), null when there is no model, and `diagnosticsJson`
// is JSON.stringify of the normalized diagnostics, "[]" when there are none.
// The resolver maps every field itself; it never relies on the default
// resolver for `model` or `errors`.
//
// In the browser the diagnostics are only ever called `diagnostics`: `errors`
// is the api's and core's name for them, and stops at the resolver.
import { diagnosticsOf, type Diagnostic } from "@graffiticode-app/core/lib/compile-problems";
import type { ModelInspection } from "@graffiticode-app/core/lib/task-api";

export const MODEL_INSPECTION_TYPE_DEFS = `
  # One stage of a task chain's compiler model (GET /model). available: false
  # (with a reason) when the stage's language has no model to inspect. Stage 0
  # is the chain's head. modelJson: JSON text, null when there is no model (a
  # blocking diagnostic, or unavailable). diagnosticsJson: JSON text of the
  # compiler's diagnostics, "[]" when none.
  type ModelInspection {
    available: Boolean!
    reason: String
    lang: String
    taskId: String!
    stage: Int!
    stageCount: Int!
    kind: String
    revision: String
    digest: String
    modelJson: String
    diagnosticsJson: String!
  }
`;

export type ModelInspectionGraphQL = {
  available: boolean;
  reason: string | null;
  lang: string | null;
  taskId: string;
  stage: number;
  stageCount: number;
  kind: string | null;
  revision: string | null;
  digest: string | null;
  modelJson: string | null;
  diagnosticsJson: string;
};

export const modelInspectionToGraphQL = (r: ModelInspection): ModelInspectionGraphQL => ({
  available: r.available,
  reason: r.reason ?? null,
  lang: r.lang,
  taskId: r.taskId,
  stage: r.stage,
  stageCount: r.stageCount,
  kind: r.kind,
  revision: r.revision,
  digest: r.digest,
  modelJson: r.model === null || r.model === undefined ? null : JSON.stringify(r.model),
  diagnosticsJson: JSON.stringify(diagnosticsOf(r.errors)),
});

// The `model` query's resolver over a reader (core's readItemModel, behind the
// caller's auth). A reader that throws (a DataRequestError) fails the query
// with its public fields; it is never read as diagnostics.
export const buildModelResolver = (read: (args: { ctx: any; id: string; stage: number }) => Promise<ModelInspection>) =>
  async (_: unknown, args: { id: string; stage?: number | null }, ctx: any) =>
    modelInspectionToGraphQL(await read({ ctx, id: args.id, stage: args.stage ?? 0 }));

// What the browser holds: the model parsed, the diagnostics normalized again
// (defense against a malformed payload), and identity enough to key Spec on.
export type ModelInspectionResult = {
  available: boolean;
  reason: string | null;
  lang: string | null;
  taskId: string;
  stage: number;
  stageCount: number;
  kind: string | null;
  revision: string | null;
  digest: string | null;
  model: unknown;
  diagnostics: Diagnostic[];
};

// A payload that can't be parsed is a request failure (it throws), never a
// diagnostic.
export const parseModelInspection = (raw: ModelInspectionGraphQL): ModelInspectionResult => {
  const { modelJson, diagnosticsJson, ...meta } = raw;
  return {
    ...meta,
    model: modelJson === null || modelJson === undefined ? null : JSON.parse(modelJson),
    diagnostics: diagnosticsOf(JSON.parse(diagnosticsJson)),
  };
};
