import { test } from "node:test";
import assert from "node:assert/strict";
import { MarkOnView } from "./mark-on-view";

function harness(displayed = () => true) {
  const sent: Array<{ id: string; revision: number; seq: number; resolve: (s: any) => void; reject: (e: unknown) => void }> = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const m = new MarkOnView({
    send: (id, revision, seq) => new Promise((resolve, reject) => { sent.push({ id, revision, seq, resolve, reject }); }),
    stillDisplayed: () => displayed(),
    onSettled: () => {},
    onChange: () => {},
    schedule: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    cancel: (t: any) => { t.live = false; },
    log: () => {},
  });
  const fire = () => { const t = timers.find(t => t.live); assert.ok(t, "a retry is pending"); t.live = false; t.fn(); };
  return { m, sent, timers, fire };
}
const flush = () => new Promise(r => setImmediate(r));
const green = (revision: number, seq: number) => ({ mark: 1, contentRevision: revision, unmarkSeq: seq });

test("one request per item, revision and unmark; the square turns green while it is in flight", async () => {
  const { m, sent } = harness();
  m.mark("A", 4, 1);
  m.mark("A", 4, 1);
  assert.equal(sent.length, 1);
  assert.equal(m.isMarked("A", 4, 1), true);
  assert.equal(m.isMarked("A", 4, 2), false, "a later unmark shows the empty square");
  sent[0].resolve(green(4, 1));
  await flush();
  assert.equal(m.isMarked("A", 4, 1), true);
});

test("a later unmark is a new key: it can be marked again", async () => {
  const { m, sent } = harness();
  m.mark("A", 4, 1);
  sent[0].resolve(green(4, 1));
  await flush();
  m.mark("A", 4, 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].seq, 2);
});

test("the server answering still unmarked (changed or unmarked again) brings the square back", async () => {
  const { m, sent } = harness();
  m.mark("A", 4, 1);
  sent[0].resolve({ mark: 6, contentRevision: 4, unmarkSeq: 2 });
  await flush();
  assert.equal(m.isMarked("A", 4, 1), false);
});

test("a failure retries on a timer, with no click; identical polls don't send duplicates", async () => {
  const { m, sent, timers, fire } = harness();
  m.mark("A", 4, 1);
  sent[0].reject(new Error("down"));
  await flush();
  assert.equal(m.isMarked("A", 4, 1), false);
  assert.equal(timers[0].ms, 2_000);
  m.mark("A", 4, 1);
  assert.equal(sent.length, 1);
  fire();
  assert.equal(sent.length, 2);
});

test("a reselect retries at once and cancels the pending timer", async () => {
  const { m, sent, timers } = harness();
  m.mark("A", 4, 1);
  sent[0].reject(new Error("down"));
  await flush();
  m.mark("A", 4, 1, { explicit: true });
  assert.equal(sent.length, 2);
  assert.equal(timers[0].live, false);
});

test("a retry whose revision or unmark is no longer shown sends nothing", async () => {
  let shown = true;
  const { m, sent, fire } = harness(() => shown);
  m.mark("A", 4, 1);
  sent[0].reject(new Error("down"));
  await flush();
  shown = false;
  fire();
  assert.equal(sent.length, 1);
});

test("forget drops what was marked here and the item's retries", async () => {
  const { m, sent, timers } = harness();
  m.mark("A", 4, 1);
  sent[0].resolve(green(4, 1));
  m.mark("B", 2, 1);
  sent[1].reject(new Error("down"));
  await flush();
  m.forget("A");
  m.forget("B");
  assert.equal(m.isMarked("A", 4, 1), false);
  assert.equal(timers[0].live, false);
});

test("switching items cancels the old item's retries", async () => {
  const { m, sent, timers } = harness();
  m.mark("A", 4, 1);
  sent[0].reject(new Error("down"));
  await flush();
  m.cancelRetries("B");
  assert.equal(timers[0].live, false);
});
