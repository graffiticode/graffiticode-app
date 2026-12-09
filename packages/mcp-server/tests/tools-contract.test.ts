import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAIM_RELAY_DIRECTIVE,
  TOOL_SECURITY_SCHEMES,
  buildClaimFields,
  buildGeneratingResponse,
  buildReadySummary,
  classifyClientHost,
  getItemTool,
  parseHelp,
  reconnectHint,
  renderItemTool,
  tools,
  toolsForClient,
} from "../src/tools.js";
import type { AuthContext } from "../src/api.js";

type ToolRecord = Record<string, unknown> & { name: string };

// OpenAI clients now take the `openai` widget route (Phase 3); everything else
// unrecognised still gets text only. Split apart because the two now differ.
const OPENAI_CLIENTS = ["ChatGPT", "openai-apps", "openai-mcp", "openai-mcp (Codex)", "codex-mcp-client"];
// "gpt" belongs here, not above: the OpenAI route is an ALLOW-list of names we have
// actually seen (/openai|chatgpt|codex/), so a bare "gpt" is an unrecognised client
// and must get text. Same reasoning as web-sandbox.
const UNKNOWN_CLIENTS = ["web-sandbox", "some-unknown-host", "gpt", undefined as unknown as string];
const NON_CLAUDE_CLIENTS = [...OPENAI_CLIENTS, ...UNKNOWN_CLIENTS];
const WIDGET_TOOLS = new Set(["render_item"]);
// The widget's own tools, app-only (pinned by their own test).
const APP_ONLY_TOOLS = new Set(["sign_preview"]);
const expectedSchemes = JSON.parse(JSON.stringify(TOOL_SECURITY_SCHEMES));

function metaOf(tool: ToolRecord): Record<string, unknown> {
  return tool._meta as Record<string, unknown>;
}

test("every structured tool declares an output schema", () => {
  for (const tool of tools as ToolRecord[]) {
    assert.ok(tool.outputSchema, `${tool.name} is missing outputSchema`);
  }
});

test("every tool advertises optional (mixed) auth to every client (incl. unknowns)", () => {
  // v2: anonymous free-plan use AND Graffiticode sign-in. OpenAI's documented shape
  // for optional auth is both schemes, noauth plus oauth2 with the granted scopes;
  // advertising only one of them makes ChatGPT treat the tool as anonymous-only or
  // sign-in-required. The scope must be the one the OAuth server grants.
  for (const client of ["claude-ai", ...NON_CLAUDE_CLIENTS]) {
    for (const tool of toolsForClient(client) as ToolRecord[]) {
      assert.deepEqual(tool.securitySchemes, expectedSchemes, `${client}/${tool.name} top-level securitySchemes`);
      assert.deepEqual(metaOf(tool).securitySchemes, expectedSchemes, `${client}/${tool.name} _meta.securitySchemes`);
      assert.deepEqual(
        tool.securitySchemes,
        [{ type: "noauth" }, { type: "oauth2", scopes: ["graffiticode"] }],
        `${client}/${tool.name} should advertise noauth + oauth2(graffiticode)`,
      );
    }
  }
});

test("UNKNOWN clients get securitySchemes but NO widget/UI metadata", () => {
  // Still allow-list semantics. A client we do not recognise gets text, even if it
  // declares the UI extension — `web-sandbox`-style names are the family the
  // whitelist was added to catch. securitySchemes must survive regardless so
  // OpenAI's Scan Tools sees the optional-auth contract.
  for (const client of UNKNOWN_CLIENTS) {
    for (const tool of toolsForClient(client, true) as ToolRecord[]) {
      const meta = metaOf(tool);
      assert.equal(meta.ui, undefined, `${client}/${tool.name} leaked ui`);
      assert.equal(meta["ui/resourceUri"], undefined, `${client}/${tool.name} leaked ui/resourceUri`);
      assert.equal(meta["openai/outputTemplate"], undefined, `${client}/${tool.name} leaked outputTemplate`);
      assert.equal(meta["openai/resultCanProduceWidget"], undefined, `${client}/${tool.name} leaked widget hint`);
      assert.deepEqual(Object.keys(meta), ["securitySchemes"], `${client}/${tool.name} _meta should be securitySchemes-only`);
    }
  }
});

test("OpenAI clients get outputTemplate pointing at the SAME resource Claude uses", () => {
  // openai/outputTemplate is the Apps SDK's documented compatibility alias for
  // _meta.ui.resourceUri. One artifact, two key spellings — if these ever diverge,
  // ChatGPT mounts a different build than Claude does.
  const claude = toolsForClient("claude-ai", true) as ToolRecord[];
  const claudeUri = metaOf(claude.find((t) => t.name === "render_item")!)["ui/resourceUri"];
  assert.ok(typeof claudeUri === "string" && claudeUri.startsWith("ui://"));

  for (const client of OPENAI_CLIENTS) {
    // false: ChatGPT does NOT declare io.modelcontextprotocol/ui, so the route must
    // not depend on it.
    for (const tool of toolsForClient(client, false) as ToolRecord[]) {
      const meta = metaOf(tool);
      if (APP_ONLY_TOOLS.has(tool.name)) continue; // pinned by their own test below
      if (!WIDGET_TOOLS.has(tool.name)) {
        assert.deepEqual(Object.keys(meta), ["securitySchemes"], `${client}/${tool.name}`);
        continue;
      }
      assert.equal(meta["openai/outputTemplate"], claudeUri, `${client}/${tool.name} outputTemplate`);
      assert.deepEqual(meta.ui, { resourceUri: claudeUri }, `${client}/${tool.name} ui.resourceUri`);
      assert.ok(meta["openai/toolInvocation/invoking"], `${client}/${tool.name} invoking label`);
      assert.deepEqual(meta.securitySchemes, expectedSchemes, `${client}/${tool.name} securitySchemes`);
    }
  }
});

test("Claude receives the MCP App resource on widget-bearing tools, plus securitySchemes on all", () => {
  const listed = toolsForClient("claude-ai", true) as ToolRecord[];
  for (const tool of listed) {
    const meta = metaOf(tool);
    assert.deepEqual(meta.securitySchemes, expectedSchemes);
    if (APP_ONLY_TOOLS.has(tool.name)) continue; // pinned by their own test below
    if (!WIDGET_TOOLS.has(tool.name)) {
      // non-widget tools: securitySchemes only, no ui
      assert.equal(meta.ui, undefined, `${tool.name} should have no widget`);
      continue;
    }
    const ui = meta.ui as { resourceUri?: string };
    assert.match(ui.resourceUri ?? "", /^ui:\/\/graffiticode\/widget-mcp\.[a-f0-9]{8}\.html$/);
    assert.equal(meta["ui/resourceUri"], ui.resourceUri);
    assert.equal(meta["openai/resultCanProduceWidget"], undefined, "openai marker replaced by ui.resourceUri for Claude");
  }
});

// I6: the widget's app-only tool (sign_preview, a framed L0176 preview's
// signing). Only the app may call it, never the model, in both dialects; no
// widget resource of its own; only where a widget mounts.
test("the app-only sign_preview is offered only where a widget mounts, hidden from the model", () => {
  for (const [client, ui] of [["claude-ai", true], ...OPENAI_CLIENTS.map(c => [c, false] as const)] as const) {
    const tool = (toolsForClient(client, ui) as ToolRecord[]).find(t => t.name === "sign_preview");
    assert.ok(tool, `${client} is offered sign_preview`);
    const meta = metaOf(tool);
    assert.deepEqual(meta.ui, { visibility: ["app"] }, `${client} ui.visibility`);
    assert.equal(meta["openai/widgetAccessible"], true, `${client} widgetAccessible`);
    assert.equal(meta["openai/visibility"], "private", `${client} hidden from the model`);
    assert.equal(meta["openai/outputTemplate"], undefined, `${client} renders no widget of its own`);
    assert.deepEqual(meta.securitySchemes, expectedSchemes);
  }
  for (const [client, ui] of [["some-editor", false], ["web-sandbox", true], ["claude-code", false]] as const) {
    assert.ok(!(toolsForClient(client, ui) as ToolRecord[]).some(t => t.name === "sign_preview"), `${client} is not offered sign_preview`);
  }
});

test("render_item is compact while get_item preserves the legacy raw contract", () => {
  const renderProperties = (renderItemTool.outputSchema.properties ?? {}) as Record<string, unknown>;
  const rawProperties = (getItemTool.outputSchema.properties ?? {}) as Record<string, unknown>;
  assert.equal(renderProperties.src, undefined);
  assert.equal(renderProperties.data, undefined);
  // ...but the item's links ARE part of the compact contract: clients without a
  // widget (ChatGPT, Codex) get _meta.graffiticode stripped, so a link that lived
  // only in the prose summary would be unaddressable for them.
  assert.ok(renderProperties.view_url, "render_item must expose view_url as a field");
  assert.ok(renderProperties.claim_url, "render_item must expose claim_url as a field");
  assert.ok(rawProperties.src);
  assert.ok(rawProperties.data);
});

test("parseHelp rejects valid JSON that is not an array", () => {
  assert.deepEqual(parseHelp('{"user":"not history"}'), []);
  assert.deepEqual(parseHelp("null"), []);
  assert.equal(parseHelp('[{"user":"hello"}]').length, 1);
});

test("a Claude-named client that declares no MCP Apps support gets NO widget", () => {
  // Regression: Claude Code matches the /claude/i name whitelist but declares no
  // extensions (verified in production: host=claude-code v=2.1.219, extensions=[]).
  // Advertising a widget to it made every render_item render "Unable to reach
  // Graffiticode" — the host was promised an app it cannot mount, and never even
  // fetched the app HTML. Without the declaration it must get the text + link
  // fallback instead of a broken card.
  for (const declares of [false, undefined]) {
    for (const tool of toolsForClient("claude-code", declares) as ToolRecord[]) {
      const meta = metaOf(tool);
      assert.equal(meta.ui, undefined, `claude-code/${tool.name} must not advertise a widget`);
      assert.equal(meta["ui/resourceUri"], undefined, `claude-code/${tool.name} leaked ui/resourceUri`);
      // securitySchemes still reaches every client.
      assert.deepEqual(meta.securitySchemes, expectedSchemes);
    }
  }
  // And the same client WITH the declaration keeps the widget.
  const withUi = (toolsForClient("claude-code", true) as ToolRecord[]).filter((t) => WIDGET_TOOLS.has(t.name));
  assert.ok(withUi.length > 0);
  for (const tool of withUi) {
    assert.match((metaOf(tool).ui as { resourceUri?: string }).resourceUri ?? "", /^ui:\/\/graffiticode\/widget-mcp\./);
  }
});

test("the ready summary hides our placeholder name and links instead of dumping URLs", () => {
  const url = "https://app.graffiticode.org/form/ITEM?claim=JWT";

  // The console defaults an omitted name to the literal "unnamed", which made the
  // no-name branch unreachable and printed our placeholder in bold as the title.
  for (const placeholder of [null, "", "  ", "unnamed", "Unnamed", " UNNAMED "]) {
    const s = buildReadySummary(placeholder, "L0173", url);
    assert.ok(s.startsWith("Your item (L0173) is ready"), `"${placeholder}" should read as unnamed, got: ${s}`);
    assert.doesNotMatch(s, /unnamed/i, `"${placeholder}" leaked the placeholder`);
  }

  // A real name is still the title.
  assert.ok(buildReadySummary("Sales chart", "L0173", url).startsWith("**Sales chart** (L0173)"));

  // Markdown link, not a bare URL: these carry a ~250-char claim JWT.
  const s = buildReadySummary("Sales chart", "L0173", url);
  assert.ok(s.includes(`[open the form view](${url})`), s);
  assert.doesNotMatch(s, /view: https/, "URL should not be printed bare");

  // The claim message is appended verbatim and must not repeat "is ready".
  const withClaim = buildReadySummary(null, "L0173", url, "To keep it permanently, [sign in to save it](x).");
  assert.equal(withClaim.match(/is ready/g)?.length, 1, "'is ready' should appear once");
});

test("the generating response puts the real item id in the prose, not a placeholder", () => {
  // Generation is async and there is no list_items tool, so this response is the
  // only record of the handle. A client that renders text and drops
  // structuredContent — the MCP Inspector does exactly this — would otherwise be
  // told to "call render_item(item_id)" with no way to learn the id, leaving an
  // item that can never be reached again.
  for (const op of ["create", "update"] as const) {
    const r = buildGeneratingResponse("ITEM123", "0173", null, op);
    assert.equal(r.item_id, "ITEM123");
    for (const field of ["summary", "message"] as const) {
      assert.ok(String(r[field]).includes('render_item("ITEM123")'), `${op}/${field} must name the id`);
      assert.doesNotMatch(String(r[field]), /render_item\(item_id\)/, `${op}/${field} still has the placeholder`);
    }
  }
  // A named item keeps its name in the summary and still carries the id.
  const named = buildGeneratingResponse("ITEM456", "0166", "Sales table", "create");
  assert.ok(String(named.summary).includes('"Sales table"'));
  assert.ok(String(named.summary).includes('render_item("ITEM456")'));
});

test("client host classification separates the four ways a connection binds to an account", () => {
  // Claude Code must not fall into the claude.ai bucket: it takes an Authorization
  // header, and claude.ai has no header field at all. Production reports these as
  // distinct names (host=claude-code vs host=claude-ai), which is what makes the
  // split possible at all.
  assert.equal(classifyClientHost("claude-code"), "claude-code");
  assert.equal(classifyClientHost("claude-ai"), "claude-app");
  assert.equal(classifyClientHost("claude-desktop"), "claude-app");
  // The Codex CLI signs in with `codex mcp login`, so it is its own bucket even
  // though its name also matches the OpenAI pattern.
  assert.equal(classifyClientHost("codex-mcp-client"), "codex-cli");
  for (const openai of ["ChatGPT", "openai-apps", "openai-mcp"]) {
    assert.equal(classifyClientHost(openai), "openai", `${openai} should classify as openai`);
  }
  assert.equal(classifyClientHost("cursor"), "editor");
  assert.equal(classifyClientHost("Visual Studio Code"), "editor");
  // Unnamed or unrecognized clients must land somewhere renderable, never undefined.
  assert.equal(classifyClientHost(undefined), "unknown");
  assert.equal(classifyClientHost("web-sandbox"), "unknown");
});

test("the reconnect hint tells header-capable hosts about the key and never promises absent sign-in", () => {
  // Header-capable hosts point at the page, because only the page can mint a key.
  for (const host of ["claude-code", "editor"] as const) {
    assert.match(reconnectHint(host), /api-key/, `${host} should name the key placeholder`);
    assert.match(reconnectHint(host), /sign-in page issues the key/, `${host} should say where the key comes from`);
  }
  assert.match(reconnectHint("claude-code"), /claude mcp add --transport http/);
  // claude.ai / Claude desktop are told to reconnect and sign in (verified 2026-11-05).
  assert.match(reconnectHint("claude-app"), /Settings → Connectors/);
  assert.match(reconnectHint("claude-app"), /sign in with the same account/);
  // ChatGPT has no sign-in until OpenAI enables OAuth, so with the flag off (as in
  // tests) it must not be told to reconnect.
  assert.doesNotMatch(reconnectHint("openai"), /reconnect|Settings → Connectors/);
  // The Codex CLI is told to sign in, not to paste a key.
  assert.match(reconnectHint("codex-cli"), /codex mcp login/);
  assert.doesNotMatch(reconnectHint("codex-cli"), /Authorization|api-key/);
  // claude.ai/ChatGPT have no header field, so they must never be told to paste one.
  for (const host of ["claude-app", "openai"] as const) {
    assert.doesNotMatch(reconnectHint(host), /Authorization|api-key/, `${host} has no header field`);
  }
  // Every bucket returns something; an empty hint would append a bare space to the
  // claim message.
  for (const host of ["claude-code", "claude-app", "codex-cli", "openai", "editor", "unknown"] as const) {
    assert.ok(reconnectHint(host).trim().length > 0, `${host} hint must be non-empty`);
  }
});

test("free-plan claim fields carry the host bucket and the reconnect hint", () => {
  const auth: AuthContext = { type: "freePlan", sessionId: "sess-1" };
  const fields = buildClaimFields(auth, "tok-abc", "cursor");
  assert.ok(fields);
  // The console keys its connect instructions off `agent`; it must be the coarse
  // bucket, never the raw client name. Not `client=`, which the console already
  // reads app-wide as the item source surface.
  assert.match(fields.claim_url, /[?&]agent=editor(&|$)/);
  assert.doesNotMatch(fields.claim_url, /[?&]client=/);
  assert.match(fields.claim_url, /[?&]src=chat(&|$)/);
  assert.match(fields.claim_url, /[?&]token=tok-abc(&|$)/);
  assert.ok(fields.claim_message.includes(fields.claim_url), "message must carry the link");
  assert.ok(fields.claim_message.includes(reconnectHint("editor")), "message must carry the hint");
  // The deadline is the reason to act: without it "keep it permanently" never
  // said the alternative was deletion.
  assert.match(fields.claim_message, /deleted 48 hours after its last edit/);
  // The relay directive is for the agent, so it lives in `message`, never in the
  // claim_message a host may print verbatim.
  assert.ok(!fields.claim_message.includes(CLAIM_RELAY_DIRECTIVE));
  assert.match(CLAIM_RELAY_DIRECTIVE, /language they are writing in/);

  // Three surfaces can offer this claim and each needs its own value: `chat` (the
  // link an agent prints), `widget` (the in-host button, here), and `footer` (the
  // app's /form attribution bar). Collapsing any two hides which one converts.
  assert.match(fields.claim_url_widget, /[?&]src=widget(&|$)/);
  assert.match(fields.claim_url_widget, /[?&]token=tok-abc(&|$)/);
  assert.match(fields.claim_url_widget, /[?&]agent=editor(&|$)/);
  // `footer` belongs to the app page, which mints its own link — this repo must
  // never emit it, or the two render surfaces merge again.
  assert.doesNotMatch(fields.claim_url_widget, /[?&]src=footer/);
  // The chat-facing message must keep the chat attribution, or the fix inverts
  // the very thing it measures.
  assert.doesNotMatch(fields.claim_message, /[?&]src=(widget|footer)/);

  // An unnamed client still gets a well-formed URL rather than agent=undefined.
  const anon = buildClaimFields(auth, "tok-abc");
  assert.match(anon!.claim_url, /[?&]agent=unknown(&|$)/);

  // Authenticated callers are already bound to an account: no claim, no nudge.
  assert.equal(buildClaimFields({ type: "firebase", token: "t" }, "tok-abc", "cursor"), null);
  // No token (unconfigured salt) degrades to no claim fields, not a broken link.
  assert.equal(buildClaimFields(auth, null, "cursor"), null);
});

/**
 * No agent-facing text may name a retired language.
 *
 * `create_item`'s `language` parameter carried the example `'L0166'` for weeks
 * after L0166 was deprecated (2026-08-26) and left the catalog. That was harmless
 * until 2026-09-18, when a session lost mid-conversation meant `list_languages`
 * never returned — and the model, with no catalog to read, called
 * `create_item(L0166)` using the one language id it could see: the example.
 *
 * An example in a schema is not decoration. It is the fallback a model reaches
 * for when everything else fails, so it has to be a language that exists.
 */
test("tool definitions never name a retired language", async () => {
  const { tools } = await import("../src/tools.js");
  const RETIRED = ["L0166", "L0158"];
  const text = JSON.stringify(tools);
  for (const id of RETIRED) {
    assert.ok(!text.includes(id), `a tool definition still names retired language ${id}`);
  }
});

test("the advertised oauth2 scopes are exactly what the OAuth server grants", async () => {
  // A scope the server rejects (invalid_scope) would make every ChatGPT sign-in fail.
  const { handleAuthServerMetadata } = await import("../src/oauth/handlers.js");
  let body = "";
  const res = { statusCode: 200, setHeader() {}, writeHead() { return res; }, end(chunk?: string) { body = chunk ?? ""; } };
  handleAuthServerMetadata({} as never, res as never);
  const supported = JSON.parse(body).scopes_supported;
  const oauth2 = (TOOL_SECURITY_SCHEMES as readonly { type: string; scopes?: readonly string[] }[]).find((s) => s.type === "oauth2");
  assert.ok(oauth2, "an oauth2 scheme is advertised");
  assert.deepEqual([...(oauth2!.scopes ?? [])], supported);
});

// The router model: exactly the original seven tools. create_item routes to a
// language; nothing is split per language, and no tool is added.
test("exactly the seven tools, discovery included", () => {
  assert.deepEqual((tools as ToolRecord[]).map((t) => t.name).sort(), [
    "create_item", "get_item", "get_language_info", "get_spec", "list_languages", "render_item", "update_item",
  ]);
  const create = (tools as ToolRecord[]).find((t) => t.name === "create_item")!;
  const schema = create.inputSchema as { properties: Record<string, unknown>; required: string[] };
  assert.ok(schema.properties.language, "create_item still takes the routed language guess");
  assert.ok(schema.required.includes("language"));
});

// The effect boundary is stated, not hidden: authoring never writes outside
// Graffiticode, and saving to Learnosity is a console action, never update_item.
test("create_item and update_item state that they never write externally", () => {
  for (const name of ["create_item", "update_item"]) {
    const d = String((tools as ToolRecord[]).find((t) => t.name === name)!.description);
    assert.match(d, /never writes to an external system/, name);
    assert.match(d, /Learnosity item bank/, name);
    assert.match(d, /Graffiticode console/, name);
  }
  // update_item's statement stays a description, not an instruction to the
  // model: the OpenAI scan held back the version that said "never call it to
  // 'save'…" (and mentioned recording survey responses) while create_item's
  // plainer paragraph passed. Steering lives in the skills.
  const update = String((tools as ToolRecord[]).find((t) => t.name === "update_item")!.description);
  assert.doesNotMatch(update, /never call it/);
  assert.doesNotMatch(update, /survey/);
});

// update_item loses nothing: each update adds a version, get_item lists them and
// restore_version puts one back, so it is annotated non-destructive and says so.
test("update_item is non-destructive: it restores versions and says so", () => {
  const update = (tools as ToolRecord[]).find((t) => t.name === "update_item")!;
  const d = String(update.description);
  assert.equal((update.annotations as Record<string, unknown>).destructiveHint, false);
  assert.equal((update.annotations as Record<string, unknown>).readOnlyHint, false);
  assert.doesNotMatch(d, /cannot be restored|treat each update as an overwrite/);
  assert.match(d, /restore_version/);
  assert.match(d, /previous_version/);
  const input = update.inputSchema as { properties: Record<string, unknown>; required: string[] };
  assert.deepEqual(input.required, ["item_id"]);
  assert.ok(input.properties.modification && input.properties.restore_version);
  const get = (tools as ToolRecord[]).find((t) => t.name === "get_item")!;
  assert.match(String(get.description), /versions/);
  assert.ok((get.outputSchema as { properties: Record<string, unknown> }).properties.versions);
  // The other tools keep their annotations.
  for (const t of tools as ToolRecord[]) {
    if (t.name !== "update_item") assert.equal((t.annotations as Record<string, unknown>).destructiveHint, false, t.name);
  }
});

test("a deployed server refuses to author outside core mode; tests and local dev are unaffected", async () => {
  const { assertAuthoringBackend } = await import("../src/tools.js");
  const saved = { k: process.env.K_SERVICE, b: process.env.GRAFFITICODE_BACKEND };
  try {
    process.env.K_SERVICE = "mcp-service";
    delete process.env.GRAFFITICODE_BACKEND;
    assert.throws(() => assertAuthoringBackend(), /GRAFFITICODE_BACKEND=core/);
    process.env.GRAFFITICODE_BACKEND = "core";
    assert.doesNotThrow(() => assertAuthoringBackend());
    delete process.env.K_SERVICE;
    delete process.env.GRAFFITICODE_BACKEND;
    assert.doesNotThrow(() => assertAuthoringBackend());
  } finally {
    if (saved.k === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = saved.k;
    if (saved.b === undefined) delete process.env.GRAFFITICODE_BACKEND; else process.env.GRAFFITICODE_BACKEND = saved.b;
  }
});
