/**
 * The graph-scored path of model-eval (scripts/model-eval.ts), kept here without the eval's
 * production bootstrap so it can be tested: which cases are graph-scored, the preflight that
 * refuses a broken case before any spend, the runner for a case's turns, and the summary.
 *
 * Two rules the summary depends on (review of graffiticode-app#221):
 * - Whether a run is graph-scored comes from its CASE (`graphRequired`), never from whether
 *   scoring finished. A run that threw before or during scoring is a failed trial, not a run
 *   left out of the denominator: 34 passes and 4 exceptions are 34 of 38, not 34 of 34.
 * - A reference that does not compile to a graph is the eval set's error, not the model's, so it
 *   fails `preflightGraphCases` and stops the run before anything is generated.
 *
 * A case's turns. Turn 1 is the case's `prompt`, scored against `reference`; with `currentCode`
 * it edits that fixed, correct program (an edit from a known baseline). Each `followUps` entry is
 * a further turn that edits the program THIS MODEL generated on the turn before, with that
 * program's compiled data, as an agent's `update_item` would, and is scored against its own
 * reference. A run passes only when every turn passes, each on a first-pass compile.
 * Preservation on turn k compares with turn k-1's reference (turn 1: the compiled `currentCode`):
 * a fact both references share must be unchanged in the model's program.
 */
import { graphOf, scoreSoftwareGraph, type GraphCategory, type SoftwareGraph } from "./software-graph-score";

export interface GraphFollowUp { prompt: string; reference: string }
export interface GraphCase {
  id: string;
  prompt: string;
  currentCode?: string | null;
  reference?: string;
  followUps?: GraphFollowUp[];
}

export interface GraphTurn {
  turn: number;
  pass: boolean;
  counts?: Record<GraphCategory, number>;
  problems: string[];
  viewMatches?: boolean | null;
}
export interface GraphResult {
  pass: boolean;
  /** Turns scored, in order; a run stops at its first failing turn. */
  turns: GraphTurn[];
  /** Every turn's problems, prefixed with its turn when the case has more than one. */
  problems: string[];
  /** Summed over the scored turns: how many problems fell in each category. */
  counts?: Record<GraphCategory, number>;
  viewMatches?: boolean | null;
}

/** Graph-scored iff the case carries a reference; decided before the run, never by its outcome. */
export function graphRequired(c: GraphCase): boolean {
  return !!c.reference || !!c.followUps?.length;
}

/** The compiled graphs a case is scored against, from the preflight. */
export interface GraphReferences {
  /** expected[k] is turn k+1's reference graph. */
  expected: SoftwareGraph[];
  /** Turn 1's starting graph (the compiled currentCode), or null for a create case. */
  start: SoftwareGraph | null;
  /** Turn 1's starting data, given to the generator as currentData. */
  startData: unknown;
}

/**
 * Compiles every graph-scored case's references (and starting program) once. Throws, naming
 * every broken case, when any of them does not compile to a software graph, when a case has
 * follow-ups but no turn-1 reference, or when a follow-up has no reference.
 */
export async function preflightGraphCases(
  cases: GraphCase[],
  compile: (src: string) => Promise<unknown>,
): Promise<Map<string, GraphReferences>> {
  const out = new Map<string, GraphReferences>();
  const broken: string[] = [];
  const graphFor = async (what: string, src: string | undefined): Promise<{ graph: SoftwareGraph | null; data: unknown; problem?: string }> => {
    if (!src) return { graph: null, data: null, problem: `${what} is missing` };
    try {
      const data = await compile(src);
      const graph = graphOf(data);
      return graph ? { graph, data } : { graph: null, data, problem: `${what} does not compile to a software graph` };
    } catch (e: any) {
      return { graph: null, data: null, problem: `${what} does not compile: ${e?.message ?? e}` };
    }
  };
  for (const c of cases.filter(graphRequired)) {
    const problems: string[] = [];
    const expected: SoftwareGraph[] = [];
    const steps = [{ what: "reference", src: c.reference }, ...(c.followUps ?? []).map((f, i) => ({ what: `followUps[${i}].reference`, src: f.reference }))];
    for (const s of steps) {
      const g = await graphFor(s.what, s.src);
      if (g.problem) problems.push(g.problem); else expected.push(g.graph!);
    }
    let start: SoftwareGraph | null = null;
    let startData: unknown = null;
    if (c.currentCode) {
      const g = await graphFor("currentCode", c.currentCode);
      if (g.problem) problems.push(g.problem); else { start = g.graph; startData = g.data; }
    }
    if (problems.length) broken.push(`${c.id}: ${problems.join("; ")}`);
    else out.set(c.id, { expected, start, startData });
  }
  if (broken.length) throw new Error(`graph preflight: ${broken.length} broken case(s), nothing run:\n  ${broken.join("\n  ")}`);
  return out;
}

/** One generation as the runner sees it. */
export interface GraphGeneration { code?: string | null; taskId?: string | null; firstPass: boolean }
export interface GraphDeps {
  /** Generates a follow-up turn: `prompt` applied to `currentCode` (the model's own last program). */
  generate(turn: { turn: number; prompt: string; currentCode: string; currentData: unknown }): Promise<GraphGeneration>;
  /** A task's compiled data; throws when it does not compile. */
  dataForTask(taskId: string): Promise<unknown>;
}

/** The failed result for a run that did not get through scoring (generation or scoring threw). */
export function graphFailure(reason: string, turns: GraphTurn[] = []): GraphResult {
  const failed = { turn: turns.length + 1, pass: false, problems: [reason] };
  return assemble([...turns, failed], false);
}

function assemble(turns: GraphTurn[], multi: boolean): GraphResult {
  const counts = {} as Record<GraphCategory, number>;
  let any = false;
  for (const t of turns) for (const [k, n] of Object.entries(t.counts ?? {})) { counts[k as GraphCategory] = (counts[k as GraphCategory] ?? 0) + n; any = true; }
  const views = turns.map((t) => t.viewMatches).filter((v) => v !== undefined && v !== null);
  return {
    pass: turns.length > 0 && turns.every((t) => t.pass),
    turns,
    problems: turns.flatMap((t) => t.problems.map((p) => (multi || turns.length > 1 ? `turn ${t.turn}: ${p}` : p))),
    counts: any ? counts : undefined,
    viewMatches: views.length ? views.every(Boolean) : null,
  };
}

/**
 * Scores a run's turns. `opening` is turn 1 as the caller generated it; follow-up turns are
 * generated here through `deps`. Never throws: an error on any turn is that turn's failure.
 */
export async function runGraphSteps(c: GraphCase, refs: GraphReferences, opening: GraphGeneration, deps: GraphDeps): Promise<GraphResult> {
  const multi = !!c.followUps?.length;
  const turns: GraphTurn[] = [];
  let gen = opening;
  for (let k = 0; k < refs.expected.length; k++) {
    const turn = k + 1;
    try {
      if (k > 0) {
        const prev = turns[k - 1] as GraphTurn & { code: string; data: unknown };
        gen = await deps.generate({ turn, prompt: c.followUps![k - 1].prompt, currentCode: prev.code, currentData: prev.data });
      }
      if (!gen.firstPass || !gen.taskId || !gen.code) {
        turns.push({ turn, pass: false, problems: [gen.firstPass ? "no program" : "not a first-pass compile"] });
        break;
      }
      const data = await deps.dataForTask(gen.taskId);
      const actual = graphOf(data);
      if (!actual) { turns.push({ turn, pass: false, problems: ["the program does not compile to a graph"] }); break; }
      const s = scoreSoftwareGraph(refs.expected[k], actual, k === 0 ? refs.start : refs.expected[k - 1]);
      const t: GraphTurn = { turn, pass: s.pass, counts: s.counts, problems: s.problems.map((p) => `${p.category}: ${p.detail}`), viewMatches: s.viewMatches };
      // The next turn edits this program; kept off the enumerable result.
      Object.defineProperties(t, { code: { value: gen.code }, data: { value: data } });
      turns.push(t);
      if (!s.pass) break;
    } catch (e: any) {
      turns.push({ turn, pass: false, problems: [`error: ${e?.message ?? e}`] });
      break;
    }
  }
  return assemble(turns, multi);
}

/**
 * The graph a run that THREW keeps (model-eval's runOne catch): a graph-scored run's result if it
 * got one before the throw, else a failure naming the error; undefined for a case not graph-scored.
 */
export function graphOnError(run: { graphRequired?: boolean; graph?: GraphResult }, error: string): GraphResult | undefined {
  if (!run.graphRequired) return run.graph;
  return run.graph ?? graphFailure(`run failed: ${error}`);
}

/** The graph rate over every run of a graph-scored case; a run without a result counts as failed. */
export function summarizeGraph(runs: Array<{ graphRequired?: boolean; graph?: GraphResult }>) {
  const judged = runs.filter((r) => r.graphRequired);
  const passed = judged.filter((r) => r.graph?.pass === true).length;
  const failures: Record<string, number> = {};
  for (const r of judged) {
    if (r.graph?.pass) continue;
    const cats = Object.entries(r.graph?.counts ?? {}).filter(([, n]) => n).map(([c]) => c);
    for (const c of cats.length ? cats : [r.graph ? "not scored" : "error"]) failures[c] = (failures[c] ?? 0) + 1;
  }
  return { judged: judged.length, passed, rate: judged.length ? passed / judged.length : null, failures };
}
