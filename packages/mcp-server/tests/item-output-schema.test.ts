/**
 * The handlers' real output validates against the tools' own outputSchema.
 *
 * get_item spreads the item's hydration into structuredContent, and its schema
 * forbids undeclared properties, so a widget-only field leaking into that
 * hydration makes a validating client reject the whole response. `frame_url`
 * (free-plan L0176 only) did exactly that. This drives get_item and render_item
 * end to end against a stubbed console, through formatToolResult, and validates
 * what a client receives, for a free-plan and a signed-in caller.
 */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import Ajv from "ajv";
import { readFileSync } from "node:fs";

delete process.env.GRAFFITICODE_BACKEND;
const { handleToolCall, getItemTool, renderItemTool, createItemTool, updateItemTool, renderIdOf, buildRestoredResponse, withheldStructuredFields } = await import("../src/tools.js");
const { formatToolResult } = await import("../src/tool-result.js");

const ITEM = {
  id: "item-1",
  name: "Presidents",
  taskId: "task-1",
  lang: "0176",
  help: null,
  isPublic: false,
  created: "2026-10-22T00:00:00Z",
  updated: "2026-10-22T00:00:00Z",
  client: "mcp",
  claimToken: null,
  generationStatus: "ready",
  generationError: null,
  generationStartedAt: null,
  generationDeadlineAt: null,
  generationChars: null,
  task: { id: "task-1", lang: "0176", code: "{}", src: "items [] {}.." },
};
const DATA = {
  type: "questions",
  data: { questions: [{ response_id: "r1", type: "orderlist", stimulus: "Order them", list: ["a", "b"] }] },
  request: { consumer_key: "K", signature: "$02$x", questions: [] },
};

// The console's GraphQL, answered per operation.
// Which state the stubbed console reports for the item (a test can make it
// still-generating).
let itemState: Record<string, unknown> = {};
globalThis.fetch = (async (_url: string, init: { body: string }) => {
  const { query } = JSON.parse(init.body);
  const data = /GetItemWithTask/.test(query) ? { item: { ...ITEM, ...itemState } }
    : /GetData/.test(query) ? { data: JSON.stringify(DATA) }
    : /StartCodeGeneration/.test(query) ? { startCodeGeneration: { itemId: "item-1", status: "generating", workspaceNamespace: null } }
    : {};
  return { ok: true, status: 200, json: async () => ({ data }), text: async () => "" };
}) as never;

const ajv = new Ajv({ strict: false, allErrors: true });
const validGetItem = ajv.compile(getItemTool.outputSchema as object);
const validRenderItem = ajv.compile(renderItemTool.outputSchema as object);
const validCreateItem = ajv.compile(createItemTool.outputSchema as object);
const validUpdateItem = ajv.compile(updateItemTool.outputSchema as object);

const FREE = { type: "freePlan", sessionId: "s-1" };
const SIGNED_IN = { type: "firebase", token: "t", source: "oauth" };

async function call(
  tool: string,
  auth: unknown,
  args: Record<string, unknown> = { item_id: "item-1" },
  client: { clientKind: string; declaresUi: boolean } = { clientKind: "openai-mcp", declaresUi: true },
) {
  const ctx = { auth, ...client } as never;
  // As server.ts formats it, withholding what a published schema doesn't declare.
  const result = (await handleToolCall(ctx, tool, args)) as Record<string, unknown>;
  return formatToolResult(result, { withhold: withheldStructuredFields(tool, result) });
}

for (const [who, auth] of [["free-plan", FREE], ["signed-in", SIGNED_IN]] as const) {
  test(`${who} get_item for L0176 validates against its outputSchema`, async () => {
    const res = await call("get_item", auth);
    const sc = res.structuredContent as Record<string, unknown>;
    assert.ok(validGetItem(sc), JSON.stringify(validGetItem.errors));
    assert.equal("frame_url" in sc, false);
  });

  test(`${who} render_item for L0176 validates against its outputSchema`, async () => {
    const res = await call("render_item", auth);
    const sc = res.structuredContent as Record<string, unknown>;
    assert.ok(validRenderItem(sc), JSON.stringify(validRenderItem.errors));
    assert.equal("frame_url" in sc, false, "never in a field a model reads");
  });
}

test("frame_url reaches render_item's widget hydration, signed in or not, and never names the task", async () => {
  for (const auth of [FREE, SIGNED_IN]) {
    const res = await call("render_item", auth);
    const hydration = (res._meta as { graffiticode: Record<string, unknown> }).graffiticode;
    assert.equal(hydration.frame_url, "https://l0176.graffiticode.org/form?source=parent");
  }
});

// update_item's output schema as ChatGPT has it published (read from the portal).
const publishedUpdateItem = ajv.compile(JSON.parse(readFileSync(new URL("./snapshots/published-item-output-schemas.json", import.meta.url), "utf8")).update_item);

// create_item / update_item return a "generating" result that carries `summary`;
// their schema forbids undeclared properties, so an undeclared field made every
// result invalid for a validating client.
for (const [who, auth] of [["free-plan", FREE], ["signed-in", SIGNED_IN]] as const) {
  test(`${who} create_item output validates against its outputSchema`, async () => {
    const res = await call("create_item", auth, { language: "L0176", description: "A multiple choice question about photosynthesis." });
    const sc = res.structuredContent as Record<string, unknown>;
    assert.equal(sc.status, "generating");
    assert.ok(validCreateItem(sc), JSON.stringify(validCreateItem.errors));
  });

  test(`${who} update_item output validates against its outputSchema, and by default against the published one`, async () => {
    const res = await call("update_item", auth, { item_id: "item-1", modification: "Make it harder." });
    const sc = res.structuredContent as Record<string, unknown>;
    assert.equal(sc.status, "generating");
    assert.ok(validUpdateItem(sc), JSON.stringify(validUpdateItem.errors));
    // Not emitted until the definitions declaring them are published (MCP_ITEM_VERSIONS):
    // previous_version, and summary, which the published schema predates.
    assert.equal("previous_version" in sc, false);
    assert.equal("summary" in sc, false);
    assert.ok(publishedUpdateItem(sc), JSON.stringify(publishedUpdateItem.errors));
    // The prose still reaches the client: the text block is the summary, and message has it too.
    const raw = (await handleToolCall({ auth, clientKind: "openai-mcp", declaresUi: true } as never, "update_item", { item_id: "item-1", modification: "Make it harder." })) as Record<string, unknown>;
    assert.equal(typeof raw.summary, "string");
    assert.deepEqual(res.content, [{ type: "text", text: raw.summary }]);
    assert.equal(sc.message, raw.message);
  });

  test(`${who} update_item with MCP_ITEM_VERSIONS=on names the version it replaces`, async () => {
    process.env.MCP_ITEM_VERSIONS = "on";
    try {
      const res = await call("update_item", auth, { item_id: "item-1", modification: "Make it harder." });
      const sc = res.structuredContent as Record<string, unknown>;
      assert.ok(validUpdateItem(sc), JSON.stringify(validUpdateItem.errors));
      // The version this update replaces, so it can be undone with restore_version.
      assert.equal(sc.previous_version, ITEM.taskId);
      assert.equal(typeof sc.summary, "string", "summary is back in structuredContent");
      assert.equal(publishedUpdateItem(sc), false, "which the published schema rejects: hence the flag");
      assert.deepEqual(publishedUpdateItem.errors?.map(e => (e.params as { additionalProperty?: string }).additionalProperty).sort(), ["previous_version", "summary"]);
    } finally {
      delete process.env.MCP_ITEM_VERSIONS;
    }
  });
}

test("only an ordinary update_item result withholds summary, and only while MCP_ITEM_VERSIONS is off", () => {
  const update = { operation: "update", status: "generating", summary: "s" };
  assert.deepEqual(withheldStructuredFields("update_item", update, {}), ["summary"]);
  assert.deepEqual(withheldStructuredFields("update_item", update, { MCP_ITEM_VERSIONS: "on" }), []);
  assert.deepEqual(withheldStructuredFields("update_item", { operation: "restore", status: "ready" }, {}), []);
  assert.deepEqual(withheldStructuredFields("create_item", { operation: "create", status: "generating" }, {}), []);
  assert.deepEqual(withheldStructuredFields("get_item", { status: "ready", summary: "s" }, {}), []);
  // formatToolResult keeps the text block from the whole result.
  const r = formatToolResult({ ...update, message: "m" }, { withhold: ["summary"] });
  assert.deepEqual(r.structuredContent, { operation: "update", status: "generating", message: "m" });
  assert.deepEqual(r.content, [{ type: "text", text: "s" }]);
});

// A restore is immediate: "ready", operation "restore", naming the version it replaced.
test("a restore's result validates against update_item's outputSchema", () => {
  for (const [previous, restored] of [["task-0", true], ["task-1", false], [null, true]] as const) {
    const r = buildRestoredResponse("item-1", "0176", "Quiz", previous, restored);
    assert.ok(validUpdateItem(r), JSON.stringify(validUpdateItem.errors));
    assert.equal(r.status, "ready");
    assert.equal(r.operation, "restore");
    assert.equal(r.previous_version, previous);
    if (restored && previous) assert.match(String(r.message), new RegExp(`restore_version "${previous}"`));
  }
});

// create_item's published definition is unchanged: its result never says "restore".
test("create_item's output schema still allows only a generating create or update", () => {
  const props = (createItemTool.outputSchema as { properties: Record<string, any> }).properties;
  assert.deepEqual(props.status, { const: "generating" });
  assert.deepEqual(props.operation, { enum: ["create", "update"] });
  assert.equal("previous_version" in props, false);
});

test("get_item's versions validate against its outputSchema", () => {
  const sc = {
    item_id: "item-1", status: "ready", language: "L0176", name: "Quiz",
    versions: [
      { version: "task-2", created: "1796200000000", label: "Make it harder.", source: "generation-job", current: true },
      { version: "task-1", created: "1796100000000", label: null, source: "unknown", current: false },
    ],
  };
  assert.ok(validGetItem(sc), JSON.stringify(validGetItem.errors));
  assert.equal(validGetItem({ ...sc, versions: [{ version: "task-1" }] }), false, "created and current are required");
  // render_item stays compact: no history.
  assert.equal("versions" in (renderItemTool.outputSchema as { properties: Record<string, unknown> }).properties, false);
});

// What the model is told to do with a ready item depends on the TOOL as well as
// the host: only render_item mounts a widget. get_item has none, so it always
// asks for the contents, even on a host that renders render_item's widget.
test("a rendering host: render_item says the item is shown; get_item still asks for the contents", async () => {
  const render = await call("render_item", SIGNED_IN);
  const get = await call("get_item", SIGNED_IN);
  const msg = (r: Record<string, unknown>) => String((r.structuredContent as Record<string, unknown>).message);
  assert.match(msg(render), /displayed above/i);
  assert.match(msg(render), /do not reproduce/i);
  assert.doesNotMatch(msg(render), /Show the user this item's contents/);
  assert.match(msg(get), /Show the user this item's contents/);
  assert.doesNotMatch(msg(get), /displayed above/i);
});

test("a client that renders no widget is asked for the contents by render_item too", async () => {
  for (const client of [
    { clientKind: "claude-code", declaresUi: false },
    { clientKind: "codex-mcp-client", declaresUi: true },
  ]) {
    const render = await call("render_item", SIGNED_IN, { item_id: "item-1" }, client);
    assert.match(String((render.structuredContent as Record<string, unknown>).message), /Show the user this item's contents/, client.clientKind);
  }
});

test("render_item carries a fresh render_id in its widget hydration only; get_item carries none", async () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const a = await call("render_item", SIGNED_IN);
  const b = await call("render_item", SIGNED_IN);
  const idOf = (r: Record<string, unknown>) => (r._meta as { graffiticode: Record<string, unknown> }).graffiticode.render_id;
  assert.match(String(idOf(a)), uuid);
  assert.notEqual(idOf(a), idOf(b), "one per call");
  assert.equal("render_id" in (a.structuredContent as Record<string, unknown>), false, "never in a field a model reads");
  // What server.ts logs on the call's mcp_tool event.
  const raw = (await handleToolCall({ auth: SIGNED_IN, clientKind: "openai-mcp", declaresUi: true } as never, "render_item", { item_id: "item-1" })) as Record<string, unknown>;
  assert.match(String(renderIdOf(raw)), uuid);
  const get = (await handleToolCall({ auth: SIGNED_IN, clientKind: "openai-mcp", declaresUi: true } as never, "get_item", { item_id: "item-1" })) as Record<string, unknown>;
  assert.equal(renderIdOf(get), undefined);
  assert.equal("render_id" in get, false);
});

// While an item is still being made, a proven widget host is told to show
// progress only: on 2026-10-23 ChatGPT wrote the spreadsheet as a table from its
// own request while render_item said "generating", then the widget mounted under
// it. create/update and render_item are quiet for such a host; get_item and
// every other client keep the old wording.
const QUIET = /Show one brief progress update.*Do not reproduce, preview, or simulate the item's contents in chat\. Call render_item\("item-1"\) to continue waiting\./;
const msgOf = (r: Record<string, unknown>) => String((r.structuredContent as Record<string, unknown>).message);
const OTHERS = [
  { clientKind: "claude-code", declaresUi: false },
  { clientKind: "codex-mcp-client", declaresUi: true },
];

test("create_item and update_item: quiet for a rendering host, unchanged for other clients", async () => {
  const create = await call("create_item", SIGNED_IN, { language: "L0176", description: "A multiple choice question about photosynthesis." });
  const update = await call("update_item", SIGNED_IN, { item_id: "item-1", modification: "Make it harder." });
  assert.match(msgOf(create), QUIET);
  assert.match(msgOf(update), QUIET);
  for (const client of OTHERS) {
    const c = await call("create_item", SIGNED_IN, { language: "L0176", description: "A multiple choice question about photosynthesis." }, client);
    const u = await call("update_item", SIGNED_IN, { item_id: "item-1", modification: "Make it harder." }, client);
    assert.match(msgOf(c), /^Generation started\./, client.clientKind);
    assert.match(msgOf(u), /^Generation started\./, client.clientKind);
  }
});

/** Run a retrieval against a still-generating item, fast-forwarding its poll deadline. */
async function stillGenerating(tool: string, client = { clientKind: "openai-mcp", declaresUi: true }) {
  itemState = { generationStatus: "generating", generationChars: 800, task: null, taskId: null };
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    const pending = call(tool, SIGNED_IN, { item_id: "item-1" }, client);
    let done = false;
    void pending.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 400 && !done; i++) {
      await new Promise((r) => setImmediate(r));
      mock.timers.tick(500);
    }
    return await pending;
  } finally {
    mock.timers.reset();
    itemState = {};
  }
}

test("render_item still generating: quiet for a rendering host, keeping the progress", async () => {
  const res = await stillGenerating("render_item");
  const sc = res.structuredContent as Record<string, unknown>;
  assert.equal(sc.status, "generating");
  assert.match(msgOf(res), QUIET);
  assert.match(msgOf(res), /~200 tokens written/, "the progress fragment is kept");
  assert.ok(validRenderItem(sc), JSON.stringify(validRenderItem.errors));
});

test("still generating: get_item, and render_item for other clients, keep the old wording", async () => {
  const get = await stillGenerating("get_item");
  assert.match(msgOf(get), /^Still generating.*call get_item\(item_id\) again/);
  for (const client of OTHERS) {
    const r = await stillGenerating("render_item", client);
    assert.match(msgOf(r), /^Still generating.*call render_item\(item_id\) again/, client.clientKind);
  }
});

// Error handling 3c: `failure` is declared in the new schemas and emitted
// only with MCP_ITEM_FAILURE=on. By default the output stays valid against
// the schemas published before 3c (a client's frozen metadata), which reject
// any undeclared field (review of #150).
const OLD = JSON.parse(readFileSync(new URL("./snapshots/pre-3c-item-output-schemas.json", import.meta.url), "utf8"));
const oldValid = { get_item: ajv.compile(OLD.get_item), render_item: ajv.compile(OLD.render_item) } as const;
const FAILURE = { code: "deadline_exceeded", retryable: true, message: "Generation did not finish in time. Try again.", recovery: { action: "none", operation: null } };
const withEnv = async <T>(value: string | undefined, fn: () => Promise<T>) => {
  const before = process.env.MCP_ITEM_FAILURE;
  if (value === undefined) delete process.env.MCP_ITEM_FAILURE; else process.env.MCP_ITEM_FAILURE = value;
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.MCP_ITEM_FAILURE; else process.env.MCP_ITEM_FAILURE = before;
    itemState = {};
  }
};

for (const tool of ["get_item", "render_item"] as const) {
  test(`by default a failed item's ${tool} output still validates against the previously published schema`, async () => {
    await withEnv(undefined, async () => {
      itemState = { generationStatus: "failed", generationError: FAILURE.message, generationFailure: FAILURE };
      const sc = (await call(tool, SIGNED_IN)).structuredContent as Record<string, unknown>;
      assert.equal("failure" in sc, false, "not emitted");
      assert.ok(oldValid[tool](sc), `old schema: ${JSON.stringify(oldValid[tool].errors)}`);
      assert.ok((tool === "get_item" ? validGetItem : validRenderItem)(sc), "new schema too");
      // The summary still follows the recorded failure: it is a string either way.
      assert.match(String(sc.summary), /Don't retry on your own/);
      assert.equal(sc.error, FAILURE.message);
    });
  });

  test(`with MCP_ITEM_FAILURE=on, ${tool} emits failure, valid for the new schema and not the old`, async () => {
    await withEnv("on", async () => {
      itemState = { generationStatus: "failed", generationError: FAILURE.message, generationFailure: FAILURE };
      const sc = (await call(tool, SIGNED_IN)).structuredContent as Record<string, unknown>;
      assert.deepEqual(sc.failure, FAILURE);
      const valid = tool === "get_item" ? validGetItem : validRenderItem;
      assert.ok(valid(sc), JSON.stringify(valid.errors));
      // Why it is gated: the previous schema rejects it, for `failure` alone.
      assert.equal(oldValid[tool](sc), false);
      assert.deepEqual(oldValid[tool].errors?.map(e => (e.params as { additionalProperty?: string }).additionalProperty), ["failure"]);
    });
  });

  test(`an older failed item's ${tool} output is unchanged, flag or not`, async () => {
    for (const flag of [undefined, "on"]) {
      await withEnv(flag, async () => {
        itemState = { generationStatus: "failed", generationError: "Generation failed: old" };
        const sc = (await call(tool, SIGNED_IN)).structuredContent as Record<string, unknown>;
        assert.equal("failure" in sc, false);
        assert.ok(oldValid[tool](sc), JSON.stringify(oldValid[tool].errors));
        assert.match(String(sc.summary), /If that reads as a temporary failure/);
      });
    }
  });
}

test("a failure not of its shape is never reported", async () => {
  await withEnv("on", async () => {
    itemState = { generationStatus: "failed", generationError: "x", generationFailure: { code: 7, retryable: "yes" } };
    const sc = (await call("get_item", SIGNED_IN)).structuredContent as Record<string, unknown>;
    assert.equal("failure" in sc, false);
    assert.ok(validGetItem(sc), JSON.stringify(validGetItem.errors));
  });
});
