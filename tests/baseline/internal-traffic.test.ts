// Our own test traffic: the trusted `internal` argument (the MCP server checked
// X-GC-Internal) is saved on the job and stamped on the funnel events its
// outcome records, and the digest's reader skips them.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness } from "./harness";
import { PROMPT } from "./helpers";

let h: Harness;
let jobs: any;
let protocol: any;
let revise: any;
let digest: any;
before(async () => {
  h = await start();
  jobs = await import("@graffiticode-app/core/generation-jobs");
  protocol = await import("@graffiticode-app/core/generation-protocol");
  revise = await import("@graffiticode-app/core/revise");
  digest = await import("../../packages/console/src/lib/funnel-digest");
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  await h.db.doc("system/generation-protocol").set({ minProtocol: 2, activatedAt: Date.now(), activatedBy: "baseline" });
  protocol.resetProtocolFloorCache();
});

const alice = { uid: "alice", token: userToken("alice") };
const ctx = { token: userToken("alice") };
const doc = async (p: string) => (await h.db.doc(p).get()).data();
const lastGenerationId = () => h.jobPayloads.at(-1).generationId;
const read = () => digest.fetchStoredEvents(new Date(Date.now() - 3_600_000), new Date(Date.now() + 60_000));
const create = (trusted: object) => revise.createFromDescription(ctx, { lang: "0175", description: PROMPT, client: "mcp" }, trusted);

test("a marked create is stamped on the job and its item_created, and the reader skips it", async () => {
  await create({ externalWrites: false, internal: true });
  await h.drainJobs();
  const id = lastGenerationId();
  assert.equal((await doc(`generation-jobs/${id}`)).envelope.internal, true);
  assert.equal((await doc(`funnel-events/${id}:item_created`)).internal, true);
  assert.deepEqual(await read(), []);
});

test("an unmarked create has no such field and is counted", async () => {
  await create({ externalWrites: false });
  await h.drainJobs();
  const id = lastGenerationId();
  assert.equal("internal" in (await doc(`generation-jobs/${id}`)).envelope, false);
  assert.equal("internal" in (await doc(`funnel-events/${id}:item_created`)), false);
  assert.deepEqual((await read()).map((e: any) => e.ev), ["item_created"]);
});

test("a failed marked job, and its retry, stay marked", async () => {
  const { itemId, generationId } = await jobs.reserveGeneration({ auth: alice, lang: "0175", client: "mcp", prompt: PROMPT, modification: PROMPT, internal: true });
  // Expired before any worker claims it: a retryable failure.
  await h.db.doc(`generation-jobs/${generationId}`).update({ "envelope.deadlineAt": Date.now() - 1 });
  await jobs.runJobV2(generationId);
  assert.equal((await doc(`funnel-events/${generationId}:item_generation_failed`)).internal, true);
  const r = await jobs.retryGeneration({ auth: alice, itemId });
  assert.equal((await doc(`generation-jobs/${r.generationId}`)).envelope.internal, true);
  await h.drainJobs();
});

test("the marker can't come from request input", async () => {
  await revise.createFromDescription(ctx, { lang: "0175", description: PROMPT, client: "mcp", internal: true } as any, { externalWrites: false });
  await h.drainJobs();
  assert.equal("internal" in (await doc(`generation-jobs/${lastGenerationId()}`)).envelope, false);
});
