import { test } from "node:test";
import assert from "node:assert/strict";
import { ViewAcknowledger } from "./view-ack";

function harness(displayed = () => true) {
  const sent: Array<{ id: string; revision: number; resolve: (s: any) => void; reject: (e: unknown) => void }> = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const settled: string[] = [];
  const ack = new ViewAcknowledger({
    send: (id, revision) => new Promise((resolve, reject) => { sent.push({ id, revision, resolve, reject }); }),
    stillDisplayed: (id, revision) => displayed(),
    onSettled: (id) => settled.push(id),
    onChange: () => {},
    schedule: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    cancel: (t: any) => { t.live = false; },
    log: () => {},
  });
  const fire = () => { const t = timers.find(t => t.live); assert.ok(t, "a retry is pending"); t.live = false; t.fn(); };
  return { ack, sent, timers, settled, fire };
}
const flush = () => new Promise(r => setImmediate(r));

test("one request per item and revision; the dot hides while it is in flight", async () => {
  const { ack, sent } = harness();
  ack.acknowledge("A", 4);
  ack.acknowledge("A", 4);
  assert.equal(sent.length, 1);
  assert.equal(ack.isAcked("A", 4), true);
  assert.equal(ack.isAcked("A", 5), false, "a newer revision shows its dot");
  sent[0].resolve({ unviewed: false, contentRevision: 4 });
  await flush();
  assert.equal(ack.isAcked("A", 4), true);
});

test("a failure brings the dot back and a timer retries it with identical polls, no click", async () => {
  const { ack, sent, timers, fire } = harness();
  ack.acknowledge("A", 4);
  sent[0].reject(new Error("down"));
  await flush();
  assert.equal(ack.isAcked("A", 4), false);
  assert.equal(timers[0].ms, 2_000);
  // A poll re-running the "not newer" branch doesn't send a duplicate.
  ack.acknowledge("A", 4);
  assert.equal(sent.length, 1);
  fire();
  assert.equal(sent.length, 2);
  sent[1].resolve({ unviewed: false, contentRevision: 4 });
  await flush();
  assert.equal(ack.isAcked("A", 4), true);
});

test("a reselect retries at once and cancels the pending timer", async () => {
  const { ack, sent, timers } = harness();
  ack.acknowledge("A", 4);
  sent[0].reject(new Error("down"));
  await flush();
  ack.acknowledge("A", 4, { explicit: true });
  assert.equal(sent.length, 2);
  assert.equal(timers[0].live, false);
});

test("a retry whose revision is no longer displayed sends nothing", async () => {
  let shown = true;
  const { ack, sent, fire } = harness(() => shown);
  ack.acknowledge("A", 4);
  sent[0].reject(new Error("down"));
  await flush();
  shown = false; // a newer remote revision landed, or the user moved on
  fire();
  assert.equal(sent.length, 1);
});

test("switching items cancels the old item's retries", async () => {
  const { ack, sent, timers } = harness();
  ack.acknowledge("A", 4);
  sent[0].reject(new Error("down"));
  await flush();
  ack.cancelRetries("B");
  assert.equal(timers[0].live, false);
});

test("the server reporting newer unviewed content brings the dot back for that row", async () => {
  const { ack, sent } = harness();
  ack.acknowledge("A", 4);
  sent[0].resolve({ unviewed: true, contentRevision: 5 });
  await flush();
  assert.equal(ack.isAcked("A", 4), false);
});
