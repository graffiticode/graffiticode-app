// update_item restore's wording, as served. The installation profile overrides a
// tool's description and the /about page (copy/mcp-tool-*.md, legal/about.html),
// so the built-in text alone proves nothing about production: #163 changed only
// the built-in text, and the candidate kept telling clients an update "cannot be
// restored" beside destructiveHint: false. Both must serve the reviewed wording
// (snapshots/reviewed-restore-copy.json), which holds with MCP_ITEM_VERSIONS off:
// undo goes through get_item's task_id, and versions / previous_version are only
// "may include".
//
// The built-in checks always run. The profile checks run with the Graffiticode
// profile loaded (GRAFFITICODE_PROFILE_DIR; it is private, so not in CI): they
// start the server with PROFILE_DIR and read every client family's tools/list and
// /about over HTTP.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const REVIEWED = JSON.parse(readFileSync(new URL("./snapshots/reviewed-restore-copy.json", import.meta.url), "utf8"));
const PROFILE = process.env.GRAFFITICODE_PROFILE_DIR ? resolve(process.env.GRAFFITICODE_PROFILE_DIR) : null;
// One client per widget route (widgetRouteFor): mcp-apps, openai, none.
const CLIENTS = [
  { name: "claude-ai", capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } } },
  { name: "openai-mcp", capabilities: {} },
  { name: "some-editor", capabilities: {} },
];

// Promises the wording must not make while the flags are off, and the undo it must teach.
function assertFlagsOffWording(updateItem: string, getItem: string) {
  assert.doesNotMatch(updateItem, /cannot be restored|treat each update as an overwrite/);
  assert.doesNotMatch(updateItem, /Every result names previous_version/);
  assert.doesNotMatch(`${updateItem}\n${getItem}`, /get_item lists them/);
  assert.match(updateItem, /call get_item\(item_id\) and keep its task_id; afterwards, call update_item\(item_id, restore_version\) with that task_id/);
  assert.match(updateItem, /may also include previous_version, and get_item may list versions/);
  assert.match(getItem, /may also list earlier versions/);
}

test("the reviewed wording works with both flags off", () => {
  assertFlagsOffWording(REVIEWED.update_item, REVIEWED.get_item);
  const about = REVIEWED.about_lines.join("\n");
  assert.match(about, /<code>update_item<\/code> with a modification, return immediately with a status of <code>generating<\/code>/);
  assert.match(about, /Restoring a version is immediate: .*returns a status of <code>ready<\/code>/);
});

test("the built-in fallbacks are the reviewed wording", async () => {
  const { updateItemTool, getItemTool } = await import("../src/tools.js");
  assert.equal(updateItemTool.description, REVIEWED.update_item);
  assert.equal(getItemTool.description, REVIEWED.get_item);
  assert.equal(updateItemTool.annotations.destructiveHint, false);
  const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  for (const line of REVIEWED.about_lines) assert.ok(server.includes(line), `built-in /about lacks: ${line}`);
});

async function startServer(env: Record<string, string>): Promise<{ port: number; child: ChildProcess }> {
  const child = spawn("node", ["dist/server.js"], {
    env: { ...process.env, PORT: "0", FREE_PLAN_NAMESPACE_SALT: "test-salt-not-a-real-secret", GRAFFITICODE_CONSOLE_URL: "http://127.0.0.1:9/api", ...env },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const port = await new Promise<number | null>(done => {
    const timer = setTimeout(() => done(null), 15_000);
    child.on("message", (m: any) => { if (m?.type === "listening") { clearTimeout(timer); done(m.port); } });
    child.once("exit", () => { clearTimeout(timer); done(null); });
  });
  if (port === null) { child.kill(); throw new Error("server did not start"); }
  return { port, child };
}

const rpcBody = async (res: Response) => {
  const text = await res.text();
  const data = text.trim().startsWith("{") ? text : text.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5)).join("");
  return JSON.parse(data);
};

test("with the Graffiticode profile loaded, every client is served the reviewed wording, and /about too",
  { skip: !PROFILE && "integration gate: set GRAFFITICODE_PROFILE_DIR to the Graffiticode profile" }, async () => {
    assert.ok(existsSync(`${PROFILE}/profile.json`), `no profile at ${PROFILE}`);
    const { port, child } = await startServer({ PROFILE_DIR: PROFILE! });
    try {
      const base = `http://localhost:${port}`;
      const health = await (await fetch(`${base}/health`)).json();
      assert.equal(health.installation.installationId, "graffiticode", "the profile is loaded");
      const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
      for (const client of CLIENTS) {
        const init = await fetch(`${base}/mcp`, {
          method: "POST", headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: client.capabilities, clientInfo: { name: client.name, version: "1.0.0" } } }),
        });
        const session = init.headers.get("mcp-session-id")!;
        await rpcBody(init);
        await fetch(`${base}/mcp`, { method: "POST", headers: { ...headers, "mcp-session-id": session }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
        const list = await fetch(`${base}/mcp`, { method: "POST", headers: { ...headers, "mcp-session-id": session }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
        const tools = (await rpcBody(list)).result.tools;
        const tool = (name: string) => tools.find((t: any) => t.name === name);
        assert.equal(tool("update_item").description, REVIEWED.update_item, `${client.name} update_item`);
        assert.equal(tool("get_item").description, REVIEWED.get_item, `${client.name} get_item`);
        assert.equal(tool("update_item").annotations.destructiveHint, false, client.name);
        assert.deepEqual(Object.keys(tool("update_item").inputSchema.properties).sort(), ["item_id", "modification", "restore_version"]);
      }
      const about = await (await fetch(`${base}/about`)).text();
      for (const line of REVIEWED.about_lines) assert.ok(about.includes(line), `/about lacks: ${line}`);
    } finally {
      child.kill();
    }
  });
