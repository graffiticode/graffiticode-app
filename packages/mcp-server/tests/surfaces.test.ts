// The item tools this server serves are exactly the ones the release's surface
// registry lists, which discovery advertises (core/src/surfaces.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { appOnlyTools, toolsForClient, widgetRouteFor } from "../src/tools.js";
import { SURFACE_FAMILIES } from "@graffiticode-app/core/surfaces";

// The item tools are the registry's. A client that mounts the widget is also
// offered the widget's own app-only tools (never the model's, never in
// discovery); any other client is offered nothing more.
test("the served item tools are the registry's, plus the widget's app-only tools where a widget mounts", () => {
  const app = appOnlyTools.map(t => t.name);
  assert.deepEqual(app, ["sign_preview"]);
  for (const [name, ui] of [["claude-ai", true], ["openai-mcp", false], ["some-editor", false]] as const) {
    const widget = widgetRouteFor(name, ui) !== "none";
    const expected = [...SURFACE_FAMILIES.items.tools, ...(widget ? app : [])].sort();
    assert.deepEqual(toolsForClient(name, ui).map(t => t.name).sort(), expected, name);
  }
  assert.equal(widgetRouteFor("some-editor", false), "none");
  for (const t of app) assert.ok(!SURFACE_FAMILIES.items.tools.includes(t), `${t} is not an item tool`);
});

test("every route the server answers itself is reserved from service surfaces", async () => {
  const { readFileSync } = await import("node:fs");
  const { isReservedMcpPath } = await import("@graffiticode-app/core/surfaces");
  const src = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const exact = [...src.matchAll(/pathname === "([^"]+)"/g)].map(m => m[1]);
  const patterns = [...src.matchAll(/pathname\.match\(\/\^((?:\\\/|[a-z.-])+)/g)].map(m => m[1].replace(/\\\//g, "/"));
  assert.ok(exact.length > 10 && patterns.length >= 2, `found ${exact.length} routes and ${patterns.length} patterns`);
  for (const path of [...exact, ...patterns]) {
    if (path === "/mcp") continue; // the item tools' endpoint, refused by its own rule
    assert.ok(isReservedMcpPath(path), `${path} isn't reserved`);
  }
});
