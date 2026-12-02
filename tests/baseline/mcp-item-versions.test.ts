// update_item restore through MCP, as production runs it (GRAFFITICODE_BACKEND=core):
//
// - Rollout (review of #163, P2 1): get_item's `versions` and an update's
//   `previous_version` are declared only in the new definitions. A client holding the
//   published ones (additionalProperties: false; ChatGPT's frozen metadata) rejects
//   them, so they are emitted only with MCP_ITEM_VERSIONS=on. So is an update's
//   structured `summary`, which ChatGPT's published update_item schema predates (its
//   prose still reaches the client as the text block). By default every result,
//   signed in and free plan, validates against the published schemas, read from the
//   portal (published-item-output-schemas.json).
// - An unreadable task response (P2 2): whatever /task answers, a restore fails with
//   a typed error whose message is fixed; the body reaches neither the result nor a log.
process.env.GRAFFITICODE_BACKEND = "core";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { format } from "node:util";
import Ajv from "ajv";
import { start, userToken, DEFAULT_PROGRAM, type Harness } from "./harness";
import { PROMPT } from "./helpers";

let h: Harness;
let tools: any;
let structured: any;
let mcpSession: any;
let toolResult: any;
before(async () => {
  h = await start();
  process.env.GRAFFITICODE_CONSOLE_URL = `${h.consoleOrigin}/api`;
  process.env.GRAFFITICODE_API_URL = h.backendOrigin;
  tools = await import("../../packages/mcp-server/src/tools");
  structured = await import("../../packages/mcp-server/src/structured-error");
  mcpSession = await import("../../packages/mcp-server/src/session-token");
  toolResult = await import("../../packages/mcp-server/src/tool-result");
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  delete process.env.MCP_ITEM_VERSIONS;
  h.setTaskGetGate(null);
  h.setLlm(() => "```\n" + DEFAULT_PROGRAM + "\n```");
});

// An update's program differs from the created one, so it is a new version.
const REVISED = 'passage "Revised"\n  type literary\n  lines [\n    "Line one."\n  ] claims []\n  evidence []\n  outcomes [] {}..';
const revising = () => h.setLlm(() => "```\n" + REVISED + "\n```");

const ajv = new Ajv({ strict: false, allErrors: true });
const OLD = JSON.parse(readFileSync(new URL("../../packages/mcp-server/tests/snapshots/published-item-output-schemas.json", import.meta.url), "utf8"));
const oldValid = { get_item: ajv.compile(OLD.get_item), render_item: ajv.compile(OLD.render_item), update_item: ajv.compile(OLD.update_item) } as const;
// The served definitions' schemas (toolsForClient adds only widget metadata to them).
const newValid = (name: "get_item" | "render_item" | "update_item") =>
  ajv.compile({ get_item: tools.getItemTool, render_item: tools.renderItemTool, update_item: tools.updateItemTool }[name].outputSchema);
const extraFields = (v: any) => (v.errors ?? []).map((e: any) => e.params?.additionalProperty).sort();

const signedIn = () => ({ auth: { type: "firebase", token: userToken("alice"), source: "raw" }, clientKind: "baseline" });
const freePlan = async () => ({
  auth: { type: "freePlan", sessionId: await mcpSession.mintSessionToken("44444444-4444-4444-8444-444444444444"), onWorkspace: () => {} },
  clientKind: "baseline",
});
const CALLERS = [["signed in", async () => signedIn()], ["free plan", freePlan]] as const;

const call = (ctx: any, name: string, args: Record<string, unknown>) => tools.handleToolCall(ctx, name, args);
// What the client receives, formatted as server.ts formats it.
const sent = (name: string, result: any) =>
  toolResult.formatToolResult(result, { withhold: tools.withheldStructuredFields(name, result) }) as { structuredContent: any; content: any[] };
async function createReady(ctx: any) {
  const c = await call(ctx, "create_item", { language: "L0175", description: PROMPT });
  await h.drainJobs();
  return c.item_id as string;
}

for (const [who, caller] of CALLERS) {
  test(`by default (${who}) get_item, render_item and update_item validate against the published schemas`, async () => {
    const ctx = await caller();
    const id = await createReady(ctx);
    const first = await call(ctx, "get_item", { item_id: id });
    assert.equal(first.status, "ready", JSON.stringify(first));
    const raw = await call(ctx, "update_item", { item_id: id, modification: "Make it shorter." });
    const { structuredContent: update, content } = sent("update_item", raw);
    assert.equal("previous_version" in update, false, "not emitted");
    assert.equal("summary" in update, false, "withheld from structuredContent");
    assert.ok(oldValid.update_item(update), JSON.stringify(oldValid.update_item.errors));
    assert.ok(newValid("update_item")(update), "the new schema accepts it too");
    // The prose isn't lost: it is the text block, and message carries it too.
    assert.deepEqual(content, [{ type: "text", text: raw.summary }]);
    assert.match(update.message, /render_item|get_item/);
    await h.drainJobs();
    for (const name of ["get_item", "render_item"] as const) {
      const sc = sent(name, await call(ctx, name, { item_id: id })).structuredContent;
      assert.equal(sc.status, "ready", JSON.stringify(sc));
      assert.equal("versions" in sc, false, `${name}: not emitted`);
      assert.ok(oldValid[name](sc), `${name}: ${JSON.stringify(oldValid[name].errors)}`);
      assert.ok(newValid(name)(sc), `${name}: the new schema accepts it too`);
    }
  });

  test(`with MCP_ITEM_VERSIONS=on (${who}) the new fields are emitted, valid for the new schemas, and only they break the old`, async () => {
    process.env.MCP_ITEM_VERSIONS = "on";
    const ctx = await caller();
    const id = await createReady(ctx);
    const before = await call(ctx, "get_item", { item_id: id });
    const original = before.versions.find((v: any) => v.current).version;
    revising();
    const update = sent("update_item", await call(ctx, "update_item", { item_id: id, modification: "Make it shorter." })).structuredContent;
    assert.equal(update.previous_version, original);
    assert.equal(typeof update.summary, "string");
    assert.ok(newValid("update_item")(update), JSON.stringify(newValid("update_item").errors));
    assert.equal(oldValid.update_item(update), false);
    assert.deepEqual(extraFields(oldValid.update_item), ["previous_version", "summary"]);
    await h.drainJobs();
    const after = sent("get_item", await call(ctx, "get_item", { item_id: id })).structuredContent;
    assert.deepEqual(after.versions.map((v: any) => v.current), [true, false]);
    assert.ok(newValid("get_item")(after), JSON.stringify(newValid("get_item").errors));
    assert.equal(oldValid.get_item(after), false);
    assert.deepEqual(extraFields(oldValid.get_item), ["versions"]);
    // render_item never lists versions: its result is the published one, flag or not.
    const rendered = sent("render_item", await call(ctx, "render_item", { item_id: id })).structuredContent;
    assert.ok(oldValid.render_item(rendered), JSON.stringify(oldValid.render_item.errors));
    // And the undo the result names works.
    const restored = sent("update_item", await call(ctx, "update_item", { item_id: id, restore_version: original })).structuredContent;
    assert.equal(restored.status, "ready");
    assert.ok(newValid("update_item")(restored), JSON.stringify(newValid("update_item").errors));
    const back = await call(ctx, "get_item", { item_id: id });
    assert.equal(back.versions.find((v: any) => v.current).version, original);
  });
}

// --- An unreadable task response -------------------------------------------------

const SENTINEL = "SENTINEL-7f3c9a-task-body";

async function capturingLogs<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: any; logs: string }> {
  const lines: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map(m => console[m]);
  for (const m of methods) (console as any)[m] = (...args: unknown[]) => { lines.push(format(...args)); };
  try {
    return { value: await fn(), logs: lines.join("\n") };
  } catch (error) {
    return { error, logs: lines.join("\n") };
  } finally {
    methods.forEach((m, i) => { (console as any)[m] = saved[i]; });
  }
}

// What a task read can answer; each restore fails the same way, differing only in
// whether trying again can help.
const RESPONSES = [
  { name: "a non-JSON 200", response: { status: 200, raw: `<html><body>${SENTINEL}</body></html>` }, retry: true },
  { name: "truncated JSON", response: { status: 200, raw: `{"status":"success","data":[{"code":"${SENTINEL}`, contentType: "application/json" }, retry: true },
  { name: "a non-JSON 503", response: { status: 503, raw: `upstream says ${SENTINEL}` }, retry: true },
  { name: "a refusal naming it", response: { status: 200, raw: JSON.stringify({ status: "error", error: { message: SENTINEL } }), contentType: "application/json" }, retry: false },
  { name: "a 404 naming it", response: { status: 404, raw: JSON.stringify({ status: "error", error: { message: SENTINEL } }), contentType: "application/json" }, retry: false },
];

for (const { name, response, retry } of RESPONSES) {
  test(`a restore whose task read gets ${name} fails typed, with a fixed message, quoting nothing`, async () => {
    process.env.MCP_ITEM_VERSIONS = "on";
    const ctx = signedIn();
    const id = await createReady(ctx);
    const original = (await call(ctx, "get_item", { item_id: id })).versions[0].version;
    revising();
    await call(ctx, "update_item", { item_id: id, modification: "Make it shorter." });
    await h.drainJobs();
    const current = (await h.db.doc(`users/alice/items/${id}`).get()).data();
    assert.notEqual(current.taskId, original, "the update made a new version");
    h.setTaskGetGate(async () => response);
    const { error, logs } = await capturingLogs(() => call(ctx, "update_item", { item_id: id, restore_version: original }));
    h.setTaskGetGate(null);
    assert.ok(error, "the restore failed");
    assert.ok(error instanceof structured.StructuredToolError, `structured: ${error?.message}`);
    assert.equal(error.publicError.code, "unavailable");
    assert.deepEqual(error.publicError.recovery, retry ? { action: "retry-same-key", operation: null } : { action: "none", operation: null });
    assert.match(error.message, /That version couldn't be read, so nothing was restored\./);
    // Neither the result the client gets nor any log line carries the body.
    const result = structured.structuredErrorResult(error, error.message);
    assert.equal(JSON.stringify(result).includes(SENTINEL), false, JSON.stringify(result));
    assert.equal(`${error.message} ${error.stack ?? ""}`.includes(SENTINEL), false);
    assert.equal(logs.includes(SENTINEL), false, logs);
    assert.match(logs, /restoreItemVersion: version could not be read/);
    // Nothing was written.
    const now = (await h.db.doc(`users/alice/items/${id}`).get()).data();
    assert.equal(now.taskId, current.taskId);
    assert.equal(now.updated, current.updated);
  });
}
