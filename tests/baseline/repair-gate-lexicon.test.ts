// Error handling 3e (review of #151): a lexicon that can't be loaded while
// verifying is the language service's outage, not the program's syntax error:
// no repair call, and the generation fails retryably. Its own file so the
// lexicon isn't cached from an earlier generation (failed loads never are).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness } from "./harness";
import { generate, ok } from "./helpers";

let h: Harness;
before(async () => { h = await start(); await h.resetFirestore(); });
after(async () => { await h?.stop(); });

const alice = { token: userToken("alice") };
async function run() {
  const before = h.llmRequests.length;
  const started = ok(await generate(h, alice, {})).startCodeGeneration;
  return { calls: h.llmRequests.length - before, item: (await h.db.doc(`users/alice/items/${started.itemId}`).get()).data()! };
}

let outage: { calls: number; item: any };

test("with the lexicon unavailable, verification stops with no repair call", async () => {
  h.setAssetDown("L0175/lexicon.json", true);
  try {
    outage = await run();
  } finally {
    h.setAssetDown("L0175/lexicon.json", false);
  }
  assert.equal(outage.item.generationStatus, "failed");
  assert.equal(outage.item.generationFailure?.retryable, true, JSON.stringify(outage.item.generationFailure));
  assert.deepEqual(outage.item.generationFailure?.recovery, { action: "none", operation: null });
});

test("and it made no more model calls than a clean generation", async () => {
  await h.resetFirestore();
  const clean = await run();
  assert.equal(clean.item.generationStatus, "ready");
  assert.equal(outage.calls, clean.calls, `repair was called: ${outage.calls} vs ${clean.calls}`);
});
