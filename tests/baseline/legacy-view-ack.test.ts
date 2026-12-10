// The shipped console's acknowledgement handler (release rmxi1al8h, kept verbatim in
// fixtures/rmxi-view-ack.ts) against the server's answers. A view never changes a mark
// now, so an unmarked item is answered unviewed at the same revision. Documents the
// limitation: that client keeps the row's dot hidden until the tab reloads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ViewAcknowledger } from "./fixtures/rmxi-view-ack";

const flush = () => new Promise(r => setImmediate(r));
async function shown(answer: { unviewed: boolean; contentRevision: number }, revision: number) {
  const a = new ViewAcknowledger({
    send: async () => answer,
    stillDisplayed: () => true,
    onSettled: () => {},
    onChange: () => {},
    schedule: () => 0,
    cancel: () => {},
    log: () => {},
  });
  a.acknowledge("it", revision);
  await flush();
  return a.isAcked("it", revision);
}

test("an item no longer flagged: the dot clears", async () => {
  assert.equal(await shown({ unviewed: false, contentRevision: 3 }, 3), true);
});

test("a newer external revision: the dot comes back", async () => {
  assert.equal(await shown({ unviewed: true, contentRevision: 4 }, 3), false);
});

test("documented limitation: an unmarked item, answered unviewed at the same revision, stays hidden in that tab", async () => {
  assert.equal(await shown({ unviewed: true, contentRevision: 3 }, 3), true);
});
