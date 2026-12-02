// Error handling 3c, through the real MCP adapters: the console's GraphQL
// (HTTP) backend and core in-process (GRAFFITICODE_BACKEND=core) must both
// keep a core error's structured fields, and both report a failed
// generation's structured failure, identically.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness } from "./harness";
import { PROMPT } from "./helpers";

let h: Harness;
let api: any;
let tools: any;
let structured: any;
before(async () => {
  h = await start();
  process.env.GRAFFITICODE_CONSOLE_URL = `${h.consoleOrigin}/api`;
  process.env.GRAFFITICODE_API_URL = h.backendOrigin;
  api = await import("../../packages/mcp-server/src/api");
  tools = await import("../../packages/mcp-server/src/tools");
  structured = await import("../../packages/mcp-server/src/structured-error");
});
after(async () => { await h?.stop(); });
beforeEach(async () => { await h.resetFirestore(); });

const user = { type: "firebase", token: userToken("alice"), source: "raw" } as const;
const ctx = { auth: user, clientKind: "baseline" };

async function both<T>(fn: () => Promise<T>): Promise<{ graphql: T; core: T }> {
  delete process.env.GRAFFITICODE_BACKEND;
  api.__resetCatalogForTest();
  const graphql = await fn();
  process.env.GRAFFITICODE_BACKEND = "core";
  api.__resetCatalogForTest();
  try {
    return { graphql, core: await fn() };
  } finally {
    delete process.env.GRAFFITICODE_BACKEND;
  }
}

async function readyItem() {
  const c = await tools.handleToolCall(ctx, "create_item", { language: "L0175", description: PROMPT });
  await h.drainJobs();
  return c.item_id;
}

test("update_item on a generating item keeps core's structured conflict, on both backends", async () => {
  const id = await readyItem();
  await h.db.doc(`users/alice/items/${id}`).update({ generation: { id: "g-busy", state: "running" }, generationStatus: "generating" });
  const outcome = await both(() => tools.handleToolCall(ctx, "update_item", { item_id: id, modification: "Make it shorter." })
    .then(() => null, (e: any) => ({ structured: e instanceof structured.StructuredToolError, message: e.message, publicError: e.publicError })));
  assert.deepEqual(outcome.core, outcome.graphql);
  assert.equal(outcome.graphql?.structured, true, JSON.stringify(outcome.graphql));
  assert.match(outcome.graphql.message, /^GraphQL error: This item is still generating/, "the message is what it always was");
  assert.deepEqual(outcome.graphql.publicError, {
    version: 1, code: "conflict", category: "conflict", recovery: { action: "read-existing", operation: null }, conflictReason: "generation_in_progress",
  });
  // And the tool result the server makes of it.
  const result = structured.structuredErrorResult(Object.assign(new structured.StructuredToolError(outcome.graphql.message, outcome.graphql.publicError)), outcome.graphql.message);
  assert.match(result.content[0].text, /^Error: GraphQL error: This item is still generating.*\n\nReason: generation_in_progress \(conflict\)\. Next: read the item again/s);
  assert.deepEqual(result._meta["graffiticode/error"], outcome.graphql.publicError);
});

const sansVersions = ({ versions, ...rest }: any) => rest;

test("get_item reports a failed generation's structured failure on both backends when enabled; an older one has none", async () => {
  const id = await readyItem();
  const ref = h.db.doc(`users/alice/items/${id}`);
  const failure = { code: "deadline_exceeded", retryable: true, message: "Generation did not finish in time. Try again.", recovery: { action: "none", operation: null } };
  await ref.update({ generationStatus: "failed", generationError: failure.message, generationFailure: failure });
  // By default `failure` isn't emitted (a client with the previous schema
  // would reject it); the summary already follows it.
  const quiet = await both(() => tools.handleToolCall(ctx, "get_item", { item_id: id }));
  // `versions` waits for MCP_ITEM_VERSIONS too, so by default the two answer alike.
  assert.equal("versions" in quiet.core, false);
  assert.deepEqual(quiet.core, quiet.graphql);
  // With it, the core backend (production's) also lists the versions a failed item
  // can be restored to (update_item restore_version); otherwise still alike.
  process.env.MCP_ITEM_VERSIONS = "on";
  let listed: any;
  try {
    listed = await both(() => tools.handleToolCall(ctx, "get_item", { item_id: id }));
  } finally {
    delete process.env.MCP_ITEM_VERSIONS;
  }
  assert.deepEqual(listed.core.versions.map((v: any) => [v.version, v.current]), [[listed.core.versions[0].version, true]]);
  assert.equal("versions" in listed.graphql, false);
  assert.deepEqual(sansVersions(listed.core), listed.graphql);
  assert.equal("failure" in quiet.graphql, false);
  assert.match(quiet.graphql.summary, /Don't retry on your own\. The failure is temporary/);
  process.env.MCP_ITEM_FAILURE = "on";
  let failed: any;
  try {
    failed = await both(() => tools.handleToolCall(ctx, "get_item", { item_id: id }));
  } finally {
    delete process.env.MCP_ITEM_FAILURE;
  }
  assert.deepEqual(sansVersions(failed.core), failed.graphql);
  assert.equal(failed.graphql.status, "failed");
  assert.equal(failed.graphql.error, failure.message, "error is unchanged");
  assert.deepEqual(failed.graphql.failure, failure);
  assert.match(failed.graphql.summary, /Don't retry on your own\. The failure is temporary/);
  // An item from before 3a: its message alone, and the advice it always had.
  await ref.update({ generationFailure: null });
  const older = await both(() => tools.handleToolCall(ctx, "get_item", { item_id: id }));
  assert.deepEqual(sansVersions(older.core), older.graphql);
  assert.equal("failure" in older.graphql, false);
  assert.match(older.graphql.summary, /If that reads as a temporary failure/);
});
