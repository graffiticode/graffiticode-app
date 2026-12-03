import assert from "node:assert/strict";
import test from "node:test";
import { logConnect, logToolCall, type SessionMeta } from "../src/events.js";

function emitted(fn: () => void): Record<string, unknown> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => { lines.push(line); };
  try { fn(); } finally { console.log = log; }
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]);
}
const who = { auth: "freePlan", session: "s" } as const;
const call = (meta: SessionMeta) => emitted(() => logToolCall({ ...who, tool: "render_item", outcome: "ok", ms: 1, meta }));

test("a marked session's events carry internal: true", () => {
  assert.equal(emitted(() => logConnect(who, { internal: true })).internal, true);
  assert.equal(call({ internal: true, clientKind: "openai-mcp" }).internal, true);
});

test("everyone else's carry no such field", () => {
  assert.equal("internal" in emitted(() => logConnect(who, {})), false);
  assert.equal("internal" in call({ clientKind: "openai-mcp" }), false);
});
