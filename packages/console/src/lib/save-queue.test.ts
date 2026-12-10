import { test } from "node:test";
import assert from "node:assert/strict";
import { SaveQueue, classifySaveError, draftPayload, MAX_TRANSIENT_FAILURES, type Draft, type SaveQueueEvent, type SaveResult } from "./save-queue";

// A send whose responses the test releases by hand, and a clock it advances.
function harness({ local = false } = {}) {
  const sent: Array<{ itemId: string; draft: Draft; resolve: (r: SaveResult) => void; reject: (e: unknown) => void }> = [];
  const events: SaveQueueEvent[] = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  let n = 0;
  const q = new SaveQueue({
    send: (itemId, draft) => new Promise((resolve, reject) => { sent.push({ itemId, draft: { ...draft }, resolve, reject }); }),
    classify: classifySaveError,
    onEvent: (e) => events.push(e),
    hasLocalDraft: () => local,
    newId: () => `d${++n}`,
    schedule: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    cancel: (t: any) => { t.live = false; },
  });
  const fire = () => { const t = timers.filter(t => t.live).shift(); assert.ok(t, "a timer is pending"); t.live = false; t.fn(); };
  return { q, sent, events, timers, fire };
}
const flush = () => new Promise(r => setImmediate(r));
const result = (saved: number, head = saved, taskId = `t${saved}`): SaveResult => ({
  savedRevision: saved, savedTaskId: taskId, savedUpdated: String(saved), headRevision: head, headTaskId: head === saved ? taskId : `t${head}`, item: {},
});
const fields = (taskId: string) => ({ taskId, help: "[]", upstreamLangs: [] });
const gqlError = (extensions: unknown, status = 200) => Object.assign(new Error("x"), { response: { status, errors: [{ message: "x", extensions }] } });
const types = (events: SaveQueueEvent[]) => events.map(e => e.type);

test("one save at a time per item; only the latest queued draft is sent next, on the confirmed base", async () => {
  const { q, sent, events } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  q.enqueue("A", fields("t2"), 2, 3);
  q.enqueue("A", fields("t3"), 3, 3);
  assert.equal(sent.length, 1, "no second request while the first is in flight");
  assert.equal(sent[0].draft.baseRevision, 3);
  sent[0].resolve(result(4));
  await flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].draft.taskId, "t3", "the intermediate draft is never sent");
  assert.equal(sent[1].draft.baseRevision, 4);
  sent[1].resolve(result(5));
  await flush();
  assert.equal(q.isDrained("A"), true);
  assert.deepEqual(types(events), ["saved", "saved", "drained"]);
});

test("a transient failure retries the same draft (same id, same base) without another edit", async () => {
  const { q, sent, events, timers, fire } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  sent[0].reject(new Error("socket hang up"));
  await flush();
  assert.equal(timers.at(-1)!.ms, 2_000);
  assert.equal(q.isDrained("A"), false);
  fire();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].draft.clientSaveId, sent[0].draft.clientSaveId);
  assert.equal(sent[1].draft.baseRevision, 3);
  sent[1].resolve(result(4));
  await flush();
  assert.equal(q.isDrained("A"), true);
  assert.deepEqual(types(events), ["failed", "saved", "drained"]);
});

test("an edit during the retry wait goes after the unresolved draft, on the base that resolution reports", async () => {
  const { q, sent, fire } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  sent[0].reject(new Error("timeout"));
  await flush();
  q.enqueue("A", fields("t2"), 2, 3);
  assert.equal(sent.length, 1, "nothing sent while the timer waits");
  fire();
  assert.equal(sent[1].draft.taskId, "t1", "the failed draft is resolved first");
  sent[1].resolve(result(4)); // a receipt: it had committed
  await flush();
  assert.equal(sent[2].draft.taskId, "t2");
  assert.equal(sent[2].draft.baseRevision, 4);
});

test("a stale-revision conflict stops the queue and drops queued drafts", async () => {
  const { q, sent, events } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  q.enqueue("A", fields("t2"), 2, 3);
  sent[0].reject(gqlError({ code: "conflict", conflictReason: "stale-revision", currentRevision: 5, currentTaskId: "t5" }));
  await flush();
  assert.equal(q.stopped("A"), "conflict");
  assert.equal(q.isDrained("A"), true, "a stopped queue doesn't hold back live sync");
  assert.equal(sent.length, 1);
  const conflict = events.find(e => e.type === "conflict") as any;
  assert.deepEqual([conflict.currentRevision, conflict.currentTaskId], [5, "t5"]);
});

test("a receipt with the head moved on pauses when a newer local draft exists", async () => {
  const { q, sent, events } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  q.enqueue("A", fields("t2"), 2, 3);
  sent[0].resolve(result(4, 5)); // S1 committed N+1; MCP has since committed N+2
  await flush();
  assert.equal(q.confirmedBase("A"), 4);
  assert.equal(q.stopped("A"), "conflict");
  assert.equal(sent.length, 1, "the newer draft would only conflict, so it isn't sent");
  assert.ok(events.some(e => e.type === "conflict"));
});

test("a receipt with the head moved on drains when nothing local is newer", async () => {
  const { q, sent } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  sent[0].resolve(result(4, 5));
  await flush();
  assert.equal(q.stopped("A"), null);
  assert.equal(q.isDrained("A"), true, "live sync then loads the head");
});

test("a permanent failure stops after one attempt; Retry resends the same draft conditionally", async () => {
  const { q, sent, timers } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  sent[0].reject(gqlError({ code: "invalid_input" }));
  await flush();
  assert.equal(q.stopped("A"), "error");
  assert.equal(timers.length, 0, "no automatic retry");
  q.resume("A");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].draft.clientSaveId, sent[0].draft.clientSaveId);
  assert.equal(sent[1].draft.baseRevision, 3);
});

test("transient failures stop the queue at the cap", async () => {
  const { q, sent, fire } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  for (let i = 1; i <= MAX_TRANSIENT_FAILURES; i++) {
    sent.at(-1)!.reject(new Error("down"));
    await flush();
    if (i < MAX_TRANSIENT_FAILURES) fire();
  }
  assert.equal(q.stopped("A"), "error");
  assert.equal(sent.length, MAX_TRANSIENT_FAILURES);
});

test("generation_in_progress is retried, not shown as a conflict", () => {
  assert.equal(classifySaveError(gqlError({ code: "conflict", conflictReason: "generation_in_progress" })).kind, "transient");
  assert.equal(classifySaveError(gqlError({ code: "conflict", conflictReason: "stale-revision" })).kind, "conflict");
  assert.equal(classifySaveError(gqlError({}, 503)).kind, "transient");
  assert.equal(classifySaveError(new Error("Failed to fetch")).kind, "transient");
});

test("Keep mine sends the local content on the current revision and asks the server to clear what it replaces", async () => {
  const { q, sent } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  sent[0].reject(gqlError({ conflictReason: "stale-revision", currentRevision: 5 }));
  await flush();
  q.keepMine("A", 5, 3, fields("mine"), 2);
  assert.equal(q.stopped("A"), null);
  assert.equal(sent[1].draft.baseRevision, 5);
  assert.deepEqual(sent[1].draft.markThrough, { revision: 5, unmarkSeq: 3 });
  assert.notEqual(sent[1].draft.clientSaveId, sent[0].draft.clientSaveId);
});

test("queues are per item: A's background save keeps A's base after the user moves to B", async () => {
  const { q, sent } = harness();
  q.enqueue("A", fields("a1"), 1, 3);
  q.enqueue("B", fields("b1"), 2, 9);
  q.enqueue("A", fields("a2"), 3, 9); // B's displayed revision passed by mistake: ignored for an existing queue
  assert.deepEqual(sent.map(s => [s.itemId, s.draft.baseRevision]), [["A", 3], ["B", 9]]);
  sent[0].resolve(result(4));
  await flush();
  assert.deepEqual([sent[2].itemId, sent[2].draft.baseRevision], ["A", 4]);
});

test("a load applied while drained rebases the next draft; not while a save is pending", async () => {
  const { q, sent } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  q.rebase("A", 7);
  assert.equal(q.confirmedBase("A"), 3, "not while in flight");
  sent[0].resolve(result(4));
  await flush();
  q.rebase("A", 7);
  q.enqueue("A", fields("t2"), 2, 0);
  assert.equal(sent[1].draft.baseRevision, 7);
});

test("reset drops everything and ignores late responses", async () => {
  const { q, sent, events } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  q.reset();
  sent[0].resolve(result(4));
  await flush();
  assert.deepEqual(events, []);
  assert.equal(q.isDrained("A"), true);
});

test("an identical draft while one is pending is not sent again", async () => {
  const { q, sent } = harness();
  q.enqueue("A", fields("t1"), 1, 3);
  q.enqueue("A", fields("t1"), 2, 3);
  sent[0].resolve(result(4));
  await flush();
  assert.equal(sent.length, 1);
});

test("draftPayload sends content only, even if a draft were given metadata", () => {
  const draft: any = { ...fields("t1"), name: "old", mark: 6, isPublic: true, clientSaveId: "d1", baseRevision: 3, editSeq: 1, source: "editor" };
  const payload = draftPayload(draft);
  assert.deepEqual(Object.keys(payload).sort(), ["baseRevision", "clientSaveId", "help", "label", "markThrough", "source", "taskId", "upstreamLangs"]);
  assert.equal((payload as any).mark, undefined);
});
