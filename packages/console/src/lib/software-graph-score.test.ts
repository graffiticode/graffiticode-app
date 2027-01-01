import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graphOf, scoreSoftwareGraph, type SoftwareGraph } from './software-graph-score';

// Turn 1 of an edit case: save-state in storage, called by post-task.
const before: SoftwareGraph = {
  snapshot: { repo: 'acme/api', revision: '1b2c3d4', time: '2026-12-29T10:00:00Z' },
  scope: 'Task state',
  nodes: [
    { id: 'api', kind: 'module', name: 'Task API', parent: null },
    { id: 'post-task', kind: 'function', name: 'postTask', parent: 'api', source: { path: 'src/routes/task.js', line: 20 } },
    { id: 'storage', kind: 'module', name: 'Task storage', parent: null },
    { id: 'save-state', kind: 'function', name: 'saveState', parent: 'storage', source: { path: 'src/storage.js', line: 48 } },
    { id: 'load-state', kind: 'function', name: 'loadState', parent: 'storage', source: { path: 'src/storage.js', line: 80 } },
  ],
  edges: [
    { from: 'post-task', to: 'save-state', inferred: false },
    { from: 'post-task', to: 'load-state', inferred: true },
  ],
  view: { expand: ['storage'] },
};
// Turn 2 asks: save-state moves to a new module "store", new revision and time, open store.
const expected: SoftwareGraph = {
  ...before,
  snapshot: { repo: 'acme/api', revision: '5e0a7b1', time: '2026-12-29T11:30:00Z' },
  nodes: [
    ...before.nodes.filter((n) => n.id !== 'save-state'),
    { id: 'store', kind: 'module', name: 'Workflow store', parent: null },
    { id: 'save-state', kind: 'function', name: 'saveState', parent: 'store', source: { path: 'src/workflow-store.js', line: 9 } },
  ],
  view: { expand: ['store'] },
};
const clone = (g: SoftwareGraph): SoftwareGraph => JSON.parse(JSON.stringify(g));
const categories = (s: ReturnType<typeof scoreSoftwareGraph>) => Object.entries(s.counts).filter(([, n]) => n > 0).map(([c]) => c).sort();

test('the exact graph passes, in any node and call order', () => {
  const actual = clone(expected);
  actual.nodes.reverse();
  actual.edges.reverse();
  const s = scoreSoftwareGraph(expected, actual, before);
  assert.equal(s.pass, true, JSON.stringify(s.problems));
  assert.equal(s.viewMatches, true);
});

test('a copied-field error fails fields, and a kept field the update left alone fails preservation too', () => {
  const actual = clone(expected);
  actual.nodes.find((n) => n.id === 'post-task')!.source!.line = 21;
  const s = scoreSoftwareGraph(expected, actual, before);
  assert.equal(s.pass, false);
  assert.deepEqual(categories(s), ['fields', 'preservation']);
});

test('the requested change done wrong fails its category but not preservation', () => {
  const actual = clone(expected);
  actual.nodes.find((n) => n.id === 'save-state')!.source!.line = 10; // the moved function's new line
  const s = scoreSoftwareGraph(expected, actual, before);
  assert.deepEqual(categories(s), ['fields']);
});

test('every id and source reference right, but the wrong owner, fails containment', () => {
  const actual = clone(expected);
  actual.nodes.find((n) => n.id === 'save-state')!.parent = 'storage';
  const s = scoreSoftwareGraph(expected, actual, before);
  assert.deepEqual(categories(s), ['containment']);
});

test('a missing or extra node fails membership', () => {
  const missing = clone(expected);
  missing.nodes = missing.nodes.filter((n) => n.id !== 'store');
  missing.nodes.find((n) => n.id === 'save-state')!.parent = 'store';
  assert.ok(scoreSoftwareGraph(expected, missing).problems.some((p) => p.category === 'membership' && p.detail === 'missing module store'));
  const extra = clone(expected);
  extra.nodes.push({ id: 'cache', kind: 'module', name: 'Cache', parent: null });
  assert.deepEqual(categories(scoreSoftwareGraph(expected, extra)), ['membership']);
});

test('a call to the wrong function fails endpoints, and dropping a kept call fails preservation', () => {
  const actual = clone(expected);
  actual.edges[1] = { from: 'load-state', to: 'save-state', inferred: true }; // the caller's callee, wired the wrong way
  const s = scoreSoftwareGraph(expected, actual, before);
  assert.deepEqual(categories(s), ['endpoints', 'preservation']);
  assert.ok(s.problems.some((p) => p.detail === 'missing call post-task → load-state'));
  assert.ok(s.problems.some((p) => p.detail === 'extra call load-state → save-state'));
});

test('a wrong inference flag fails inference', () => {
  const actual = clone(expected);
  actual.edges[0].inferred = true;
  const s = scoreSoftwareGraph(expected, actual);
  assert.deepEqual(categories(s), ['inference']);
});

test('a snapshot or scope mismatch fails fields', () => {
  const actual = clone(expected);
  actual.snapshot.time = '2026-12-29T11:30:00+00:00';
  actual.scope = 'Task State';
  const s = scoreSoftwareGraph(expected, actual);
  assert.equal(s.counts.fields, 2);
});

test('the view is reported but never gates', () => {
  const actual = clone(expected);
  actual.view = { expand: ['storage'] };
  const s = scoreSoftwareGraph(expected, actual, before);
  assert.equal(s.pass, true);
  assert.equal(s.viewMatches, false);
});

test('graphOf reads a compiled software view, and nothing else', () => {
  const data = {
    type: 'software-view', version: 1, snapshot: before.snapshot, scope: 'Task state',
    nodes: before.nodes, edges: [{ id: 'post-task->save-state', from: 'post-task', to: 'save-state', inferred: false }],
    view: { level: 'MODULE', expand: ['storage'], show: ['CALLS'], edges: [] }, layout: {},
  };
  const g = graphOf(data)!;
  assert.deepEqual(g.edges, [{ from: 'post-task', to: 'save-state', inferred: false }]);
  assert.equal(g.view!.level, 'MODULE');
  assert.equal(graphOf({ type: 'board' }), null);
  assert.equal(graphOf(null), null);
});
