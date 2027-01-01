import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graphRequired, preflightGraphCases, runGraphSteps, graphOnError, summarizeGraph, type GraphCase, type GraphDeps, type GraphResult } from './graph-eval';

// A tiny fake compiler: a "program" is the name of a compiled view below.
const view = (revision: string, owner: string, line = 9) => ({
  type: 'software-view',
  snapshot: { repo: 'acme/api', revision, time: '2026-12-29T10:00:00Z' },
  scope: 'Task state',
  nodes: [
    { id: 'api', kind: 'module', name: 'Task API', parent: null },
    { id: 'post-task', kind: 'function', name: 'postTask', parent: 'api', source: { path: 'src/routes/task.js', line: 20 } },
    { id: 'storage', kind: 'module', name: 'Task storage', parent: null },
    { id: 'store', kind: 'module', name: 'Workflow store', parent: null },
    { id: 'save-state', kind: 'function', name: 'saveState', parent: owner, source: { path: `src/${owner}.js`, line } },
  ],
  edges: [{ from: 'post-task', to: 'save-state', inferred: false }],
  view: { expand: [owner] },
});
const programs: Record<string, unknown> = {
  T1: view('1b2c3d4', 'storage'),
  T2: view('5e0a7b1', 'store'),
  T2wrongOwner: view('5e0a7b1', 'storage'),
  T1wrongLine: view('1b2c3d4', 'storage', 10),
  notAGraph: { type: 'chart', series: [] },
};
const compile = async (src: string) => {
  if (!(src in programs)) throw new Error(`parse error in ${src}`);
  return programs[src];
};

const twoTurn: GraphCase = { id: 'move', prompt: 'draw it', reference: 'T1', followUps: [{ prompt: 'move saveState to store', reference: 'T2' }] };

/** Deps whose follow-up generation returns `next`, recording what it was given. */
function deps(next: string | (() => never), seen: any[] = []): GraphDeps {
  return {
    dataForTask: compile,
    generate: async (t) => {
      seen.push(t);
      if (typeof next === 'function') next();
      return { code: `code:${next}`, taskId: next as string, firstPass: true };
    },
  };
}
const opening = (task: string) => ({ code: `code:${task}`, taskId: task, firstPass: true });

test('graph scoring is decided by the case, before any run', () => {
  assert.equal(graphRequired({ id: 'a', prompt: 'p' }), false);
  assert.equal(graphRequired({ id: 'b', prompt: 'p', reference: 'T1' }), true);
  assert.equal(graphRequired(twoTurn), true);
});

test('preflight compiles every reference and starting program of the graph-scored cases only', async () => {
  const seen: string[] = [];
  const refs = await preflightGraphCases(
    [twoTurn, { id: 'edit', prompt: 'p', currentCode: 'T1', reference: 'T2' }, { id: 'plain', prompt: 'p', currentCode: 'broken' }],
    async (src) => { seen.push(src); return compile(src); },
  );
  assert.deepEqual([...refs.keys()], ['move', 'edit']);
  assert.equal(refs.get('move')!.expected.length, 2);
  assert.equal(refs.get('move')!.start, null);
  assert.equal(refs.get('edit')!.start!.snapshot.revision, '1b2c3d4');
  assert.ok(!seen.includes('broken'), 'a case that is not graph-scored is not preflighted');
});

test('an invalid reference stops the run in preflight, naming every broken case', async () => {
  await assert.rejects(
    preflightGraphCases([
      { id: 'ok', prompt: 'p', reference: 'T1' },
      { id: 'parse', prompt: 'p', reference: 'nope' },
      { id: 'kind', prompt: 'p', reference: 'notAGraph' },
      { id: 'turn2', prompt: 'p', reference: 'T1', followUps: [{ prompt: 'q', reference: '' }] },
      { id: 'start', prompt: 'p', currentCode: 'nope', reference: 'T2' },
    ], compile),
    (e: Error) => {
      assert.match(e.message, /4 broken case/);
      for (const id of ['parse', 'kind', 'turn2', 'start']) assert.match(e.message, new RegExp(`\\b${id}: `));
      assert.doesNotMatch(e.message, /\bok: /);
      assert.match(e.message, /kind: reference does not compile to a software graph/);
      assert.match(e.message, /turn2: followUps\[0\]\.reference is missing/);
      return true;
    },
  );
});

test('a true two-turn holdout feeds the model its own turn-1 program and data, and passes only when both turns do', async () => {
  const refs = (await preflightGraphCases([twoTurn], compile)).get('move')!;
  const seen: any[] = [];
  const r = await runGraphSteps(twoTurn, refs, opening('T1'), deps('T2', seen));
  assert.equal(r.pass, true, JSON.stringify(r.problems));
  assert.equal(r.turns.length, 2);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].turn, 2);
  assert.equal(seen[0].prompt, 'move saveState to store');
  assert.equal(seen[0].currentCode, 'code:T1', 'turn 2 edits the model\'s own turn-1 program');
  assert.deepEqual(seen[0].currentData, programs.T1, 'with that program\'s compiled data');

  const wrong = await runGraphSteps(twoTurn, refs, opening('T1'), deps('T2wrongOwner'));
  assert.equal(wrong.pass, false);
  assert.equal(wrong.turns[0].pass, true);
  assert.ok(wrong.problems.some((p) => p.startsWith('turn 2: containment')), JSON.stringify(wrong.problems));
});

test('a failed turn 1 fails the run and its follow-up is never generated', async () => {
  const refs = (await preflightGraphCases([twoTurn], compile)).get('move')!;
  const seen: any[] = [];
  const r = await runGraphSteps(twoTurn, refs, opening('T1wrongLine'), deps('T2', seen));
  assert.equal(r.pass, false);
  assert.equal(r.turns.length, 1);
  assert.equal(seen.length, 0);
  const notFirst = await runGraphSteps(twoTurn, refs, { ...opening('T1'), firstPass: false }, deps('T2', seen));
  assert.deepEqual(notFirst.problems, ['turn 1: not a first-pass compile']);
});

test('a generation that throws on a follow-up turn is a failed turn, not a missing result', async () => {
  const refs = (await preflightGraphCases([twoTurn], compile)).get('move')!;
  const r = await runGraphSteps(twoTurn, refs, opening('T1'), deps(() => { throw new Error('provider 529'); }));
  assert.equal(r.pass, false);
  assert.deepEqual(r.problems, ['turn 2: error: provider 529']);
});

test('a program that fails to compile when scored is a failed turn', async () => {
  const refs = (await preflightGraphCases([{ id: 'one', prompt: 'p', reference: 'T1' }], compile)).get('one')!;
  const r = await runGraphSteps({ id: 'one', prompt: 'p', reference: 'T1' }, refs, opening('missing'), deps('T2'));
  assert.equal(r.pass, false);
  assert.match(r.problems[0], /^error: parse error in missing/);
});

test('a run that threw before scoring keeps a failed graph; one that threw after keeps its result', () => {
  const thrown = graphOnError({ graphRequired: true }, 'generateCode timed out');
  assert.equal(thrown!.pass, false);
  assert.deepEqual(thrown!.problems, ['run failed: generateCode timed out']);
  const scored: GraphResult = { pass: true, turns: [{ turn: 1, pass: true, problems: [] }], problems: [] };
  assert.equal(graphOnError({ graphRequired: true, graph: scored }, 'repair turn failed'), scored);
  assert.equal(graphOnError({}, 'x'), undefined);
});

test('the rate counts every run of a graph-scored case: 34 passes and 4 exceptions are 34 of 38', () => {
  const pass: GraphResult = { pass: true, turns: [{ turn: 1, pass: true, problems: [] }], problems: [] };
  const runs = [
    ...Array.from({ length: 34 }, () => ({ graphRequired: true, graph: pass })),
    // Generation threw at turn 1 (runOne's catch → graphOnError), and the reference cache threw.
    ...Array.from({ length: 3 }, () => ({ graphRequired: true, graph: graphOnError({ graphRequired: true }, 'boom') })),
    // Defensive: a required run that somehow carries no graph at all is still a failure.
    { graphRequired: true },
    // Runs of cases that are not graph-scored do not count.
    ...Array.from({ length: 5 }, () => ({})),
  ];
  const s = summarizeGraph(runs);
  assert.equal(s.judged, 38);
  assert.equal(s.passed, 34);
  assert.ok(s.rate! < 0.9, `rate ${s.rate} must be below the 90% gate`);
  assert.deepEqual(s.failures, { 'not scored': 3, error: 1 });
  assert.equal(summarizeGraph([{}, {}]).rate, null);
});
