// Scores an L0189 generation by the graph it compiles to, not only by whether it compiles
// (graffiticode docs/l0189-r1-slice6-design.md, part C; owner amendment 2027-01-01).
//
// A model can copy every id and source reference and still put a function under the wrong
// module or connect the wrong functions. So a trial is compared with the case's EXPECTED graph,
// compiled from a reference program, on the source graph before view filtering (`nodes` and the
// program's `edges`, never `view.edges`), in six categories:
//   - fields:       the snapshot (repo, revision, time), the scope, and each node's label,
//                   path and line (and a module's role or path when the expected graph has one);
//   - membership:   exactly the expected nodes, by id, no more and no fewer;
//   - containment:  each node under its expected parent;
//   - endpoints:    exactly the expected calls, by (from, to);
//   - inference:    `inferred` exactly as expected on each expected call;
//   - preservation: for an edit case, every fact the turn-1 graph (`before`) and the expected
//                   graph share is still there and unchanged. Always a subset of the other five;
//                   reported separately because "changed something it was not asked to" is the
//                   failure an update most needs to expose.
// A trial passes only with no problem in any category. The view (`level`, `expand`, `show`) is
// reported but does not gate, because it changes what is drawn, not the facts.

export type GraphNode = {
  id: string;
  kind: string;
  name: string;
  parent: string | null;
  source?: { path: string; line: number };
  role?: string;
  path?: string;
};
export type GraphEdge = { from: string; to: string; inferred?: boolean };
export type SoftwareGraph = {
  snapshot: { repo?: string; revision?: string; time?: string };
  scope?: string | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
  view?: { level?: string; expand?: string[]; show?: string[] };
};

export type GraphCategory = "fields" | "membership" | "containment" | "endpoints" | "inference" | "preservation";
export const GRAPH_CATEGORIES: GraphCategory[] = ["fields", "membership", "containment", "endpoints", "inference", "preservation"];

export type GraphScore = {
  pass: boolean;
  problems: Array<{ category: GraphCategory; detail: string }>;
  counts: Record<GraphCategory, number>;
  viewMatches: boolean | null;
};

/** The source graph from a compiled `software-view` (its `data`), or null if it is not one. */
export function graphOf(data: unknown): SoftwareGraph | null {
  const d: any = data;
  if (!d || d.type !== "software-view" || !Array.isArray(d.nodes) || !Array.isArray(d.edges)) return null;
  return {
    snapshot: d.snapshot ?? {},
    scope: d.scope ?? null,
    nodes: d.nodes,
    edges: d.edges.map((e: any) => ({ from: e.from, to: e.to, inferred: !!e.inferred })),
    view: d.view ? { level: d.view.level, expand: d.view.expand, show: d.view.show } : undefined,
  };
}

const callKey = (e: GraphEdge) => `${e.from} → ${e.to}`;
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sorted = (xs?: string[]) => [...(xs ?? [])].sort();

/** The facts of one node that `fields` compares, as present in the expected graph. */
function nodeFields(n: GraphNode, like: GraphNode): Record<string, unknown> {
  const f: Record<string, unknown> = { kind: n.kind, name: n.name };
  if (like.source || n.source) f.source = n.source ? { path: n.source.path, line: n.source.line } : null;
  if (like.role !== undefined) f.role = n.role ?? null;
  if (like.path !== undefined) f.path = n.path ?? null;
  return f;
}

export function scoreSoftwareGraph(expected: SoftwareGraph, actual: SoftwareGraph, before?: SoftwareGraph | null): GraphScore {
  const problems: GraphScore["problems"] = [];
  const add = (category: GraphCategory, detail: string) => problems.push({ category, detail });

  for (const k of ["repo", "revision", "time"] as const) {
    if (!same(expected.snapshot[k], actual.snapshot[k])) add("fields", `snapshot ${k}: expected ${JSON.stringify(expected.snapshot[k])}, got ${JSON.stringify(actual.snapshot[k])}`);
  }
  if (!same(expected.scope, actual.scope)) add("fields", `scope: expected ${JSON.stringify(expected.scope)}, got ${JSON.stringify(actual.scope)}`);

  const exp = new Map(expected.nodes.map((n) => [n.id, n]));
  const act = new Map(actual.nodes.map((n) => [n.id, n]));
  for (const [id, n] of exp) {
    const a = act.get(id);
    if (!a) { add("membership", `missing ${n.kind} ${id}`); continue; }
    if (!same(a.parent, n.parent)) add("containment", `${id} is under ${a.parent ?? "the top level"}, expected ${n.parent ?? "the top level"}`);
    const ef = nodeFields(n, n), af = nodeFields(a, n);
    for (const k of Object.keys(ef)) if (!same(ef[k], af[k])) add("fields", `${id} ${k}: expected ${JSON.stringify(ef[k])}, got ${JSON.stringify(af[k])}`);
  }
  for (const [id, a] of act) if (!exp.has(id)) add("membership", `extra ${a.kind} ${id}`);

  const expCalls = new Map(expected.edges.map((e) => [callKey(e), e]));
  const actCalls = new Map(actual.edges.map((e) => [callKey(e), e]));
  for (const [k, e] of expCalls) {
    const a = actCalls.get(k);
    if (!a) add("endpoints", `missing call ${k}`);
    else if (!!a.inferred !== !!e.inferred) add("inference", `call ${k} is ${a.inferred ? "" : "not "}inferred, expected ${e.inferred ? "" : "not "}inferred`);
  }
  for (const k of actCalls.keys()) if (!expCalls.has(k)) add("endpoints", `extra call ${k}`);

  if (before) {
    // A fact the update leaves alone: present, identical, in both `before` and `expected`.
    const bn = new Map(before.nodes.map((n) => [n.id, n]));
    for (const [id, n] of exp) {
      const b = bn.get(id);
      if (!b || !same(nodeFields(b, n), nodeFields(n, n)) || !same(b.parent, n.parent)) continue;
      const a = act.get(id);
      if (!a || !same(nodeFields(a, n), nodeFields(n, n)) || !same(a.parent, n.parent)) add("preservation", `${id} was not asked to change but did`);
    }
    const bc = new Map(before.edges.map((e) => [callKey(e), e]));
    for (const [k, e] of expCalls) {
      const b = bc.get(k);
      if (!b || !!b.inferred !== !!e.inferred) continue;
      const a = actCalls.get(k);
      if (!a || !!a.inferred !== !!e.inferred) add("preservation", `call ${k} was not asked to change but did`);
    }
    for (const k of ["repo", "revision", "time"] as const) {
      if (same(before.snapshot[k], expected.snapshot[k]) && !same(actual.snapshot[k], expected.snapshot[k])) add("preservation", `snapshot ${k} was not asked to change but did`);
    }
  }

  const counts = Object.fromEntries(GRAPH_CATEGORIES.map((c) => [c, problems.filter((p) => p.category === c).length])) as Record<GraphCategory, number>;
  const viewMatches = expected.view && actual.view
    ? (expected.view.level ?? null) === (actual.view.level ?? null) && same(sorted(expected.view.expand), sorted(actual.view.expand)) && same(sorted(expected.view.show), sorted(actual.view.show))
    : null;
  return { pass: problems.length === 0, problems, counts, viewMatches };
}
