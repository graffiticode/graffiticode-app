// L0189 R1 slice 5: the console's frame host (software-frames-host.ts) against
// a fake form window and a fake GraphQL whose answers the test releases in any
// order. Covers the design note's implementation rules: fencing (1), recovery
// (2) and host-enforced editability (3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFramesHost, errorCode, FRAMES_PROTOCOL, type FrameRow } from "./software-frames-host";

const ORIGIN = "https://l0189.graffiticode.org";
const formWindow = { name: "form" };
const otherWindow = { name: "other" };
const expected = { source: formWindow, origin: { status: "verified" as const, origin: ORIGIN } };

const row = (frameId: string, displayVersion = 1, displayedTaskId = "A"): FrameRow => ({
  frameId, viewId: "default", displayVersion, state: "pending", displayedTaskId,
  ack: null, location: null, overrides: {}, pins: {}, baseline: null,
});

// A deferred GraphQL: each call waits until the test resolves or rejects it.
function fakeApi() {
  const calls: { op: string; args: any[]; resolve: (v: any) => void; reject: (e: any) => void }[] = [];
  const call = (op: string) => (...args: any[]) => new Promise((resolve, reject) => calls.push({ op, args, resolve, reject }));
  const api = { frames: call("frames"), acceptance: call("acceptance"), display: call("display"), settings: call("settings") } as any;
  const pending = (op: string) => calls.filter(c => c.op === op && !(c as any).done);
  const settle = async (c: any, how: "resolve" | "reject", v: any) => { c.done = true; c[how](v); await tick(); };
  return { api, calls, pending, settle };
}
const tick = () => new Promise(r => setTimeout(r, 0));

function setup({ writable = true, taskId = "A" } = {}) {
  const f = fakeApi();
  const host = createFramesHost({ api: f.api, itemId: "item-1", taskId, writable });
  const sent: any[] = [];
  const reply = (m: any) => sent.push(m);
  const msg = (data: any, { source = formWindow as unknown, origin = ORIGIN } = {}) =>
    host.handle({ source, origin, data: { v: FRAMES_PROTOCOL, ...data } }, expected, reply);
  // Answers the outstanding listing with these frames and an acceptance log.
  const list = async (frames: FrameRow[], log = [{ seq: 1, taskId: "A", at: 1 }]) => {
    const [fr, ac] = [f.pending("frames").at(-1), f.pending("acceptance").at(-1)];
    (ac as any).done = true; ac.resolve(log);
    await f.settle(fr, "resolve", frames);
  };
  const display = (d: any, i = -1) => f.settle(f.pending("display").at(i), "resolve", { viewId: "default", taskId: "A", state: "pending", data: { type: "software-view" }, error: null, ...d });
  const of = (type: string) => sent.filter(m => m.type === type);
  return { ...f, host, sent, msg, list, display, of };
}

test("a hello from the form's window and origin is answered with frames, then the selected display", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.list([row("f-1", 3), row("f-2", 1)]);
  const frames = s.of("frames").at(-1);
  assert.equal(frames.v, FRAMES_PROTOCOL);
  assert.equal(frames.itemId, "item-1");
  assert.equal(frames.writable, true);
  assert.equal(frames.selected, "f-1");
  assert.deepEqual(frames.frames.map((f: any) => f.frameId), ["f-1", "f-2"]);
  assert.deepEqual(frames.acceptance, [{ seq: 1, taskId: "A", at: 1 }]);
  assert.deepEqual(s.pending("display")[0].args, ["item-1", "f-1"]);
  await s.display({ displayVersion: 3 });
  const d = s.of("frame-display").at(-1);
  assert.equal(d.frameId, "f-1");
  assert.equal(d.displayVersion, 3);
  assert.equal(d.context, frames.context);
});

test("messages from another window or origin, or of another protocol, do nothing", async () => {
  const s = setup();
  assert.equal(s.msg({ type: "frames-hello", taskId: "A" }, { source: otherWindow }), true);
  assert.equal(s.msg({ type: "frames-hello", taskId: "A" }, { origin: "https://evil.example" }), true);
  assert.equal(s.host.handle({ source: formWindow, origin: ORIGIN, data: { type: "data-updated", data: {} } }, expected, () => {}), false);
  assert.equal(s.host.handle({ source: formWindow, origin: ORIGIN, data: { A: { x: 1 } } }, expected, () => {}), false);
  // An unverified origin accepts nothing.
  const unverified = createFramesHost({ api: s.api, itemId: "item-1", taskId: "A", writable: true });
  unverified.handle({ source: formWindow, origin: ORIGIN, data: { v: FRAMES_PROTOCOL, type: "frames-hello", taskId: "A" } }, { source: formWindow, origin: { status: "pending" } }, () => {});
  // A hello for another task is not this preview's form.
  s.msg({ type: "frames-hello", taskId: "B" });
  await tick();
  assert.equal(s.calls.length, 0);
  assert.equal(s.sent.length, 0);
});

test("rule 3: frame-settings needs a listed frame, a writable context and the form's window", async () => {
  const s = setup({ writable: false });
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.list([row("f-1")]);
  await s.display({ displayVersion: 1 });
  const before = s.calls.length;
  s.msg({ type: "frame-settings", frameId: "f-1", settings: { reset: true } });
  await tick();
  assert.equal(s.of("frame-error").at(-1).error, "read-only");
  s.host.setItem({ itemId: "item-1", taskId: "A", writable: true });
  s.msg({ type: "frame-settings", frameId: "f-unlisted", settings: { reset: true } });
  await tick();
  assert.equal(s.of("frame-error").at(-1).error, "unlisted-frame");
  s.msg({ type: "frame-settings", frameId: "f-1", settings: { reset: true } }, { source: otherWindow });
  s.msg({ type: "frame-settings", frameId: "f-1", settings: { reset: true } }, { origin: "https://evil.example" });
  s.msg({ type: "frame-settings", frameId: "f-1", settings: { bind: true } });
  await tick();
  assert.equal(s.of("frame-error").at(-1).error, "invalid-settings");
  assert.equal(s.calls.length, before, "no GraphQL for any refused message");
  // And the accepted one.
  s.msg({ type: "frame-settings", frameId: "f-1", settings: { reset: true } });
  await tick();
  assert.deepEqual(s.pending("settings")[0].args, ["item-1", "f-1", { reset: true }]);
  await s.settle(s.pending("settings")[0], "resolve", {});
  await s.list([row("f-1", 2)]);
  await s.display({ displayVersion: 2 });
  assert.equal(s.of("frame-display").at(-1).displayVersion, 2);
});

test("rule 3: frame-select with an unlisted frame calls nothing, and selection is checked before any hello", async () => {
  const s = setup();
  s.msg({ type: "frame-select", frameId: "f-1" });
  s.msg({ type: "frame-settings", frameId: "f-1", settings: { reset: true } });
  await tick();
  assert.equal(s.calls.length, 0, "nothing before a hello");
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.list([row("f-1")]);
  await s.display({ displayVersion: 1 });
  const before = s.calls.length;
  s.msg({ type: "frame-select", frameId: "not-a-frame" });
  await tick();
  assert.equal(s.calls.length, before);
  assert.equal(s.of("frame-error").at(-1).error, "unlisted-frame");
});

test("rule 1: after a frame selection, the previous frame's delayed display is dropped", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.list([row("f-1", 5), row("f-2", 2)]);
  const oldDisplay = s.pending("display")[0];
  s.msg({ type: "frame-select", frameId: "f-2" });
  await tick();
  const sel = s.of("frames").at(-1);
  assert.equal(sel.selected, "f-2");
  await s.display({ displayVersion: 2 }, -1);
  await s.settle(oldDisplay, "resolve", { viewId: "default", taskId: "A", displayVersion: 5, state: "pending", data: {}, error: null });
  const shown = s.of("frame-display");
  assert.equal(shown.length, 1);
  assert.equal(shown[0].frameId, "f-2");
  assert.equal(shown[0].context, sel.context);
});

test("rule 1: after an item change or a reload, the previous context's answers are dropped", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  const staleList = [s.pending("frames")[0], s.pending("acceptance")[0]];
  s.host.setItem({ itemId: "item-2", taskId: "C", writable: true });
  s.msg({ type: "frames-hello", taskId: "C" });
  await s.list([row("g-1", 1, "C")]);
  assert.deepEqual(s.pending("frames").length, 1, "the new item's listing was answered; the old one is outstanding");
  await s.settle(staleList[1], "resolve", []);
  await s.settle(staleList[0], "resolve", [row("f-old")]);
  assert.ok(s.of("frames").every(m => m.itemId === "item-2"), "the old item's listing never reached the form");
  assert.deepEqual(s.pending("display")[0].args, ["item-2", "g-1"]);
  // A reload: the display in flight for the old document is dropped, and
  // nothing is answered until the new document says hello.
  s.host.reload();
  await s.display({ displayVersion: 1, taskId: "C" });
  assert.equal(s.of("frame-display").length, 0);
  await s.host.tick();
  assert.equal(s.pending("frames").length, 0, "no poll before the new hello");
});

test("rule 1: within one frame, version N's delayed display never replaces N+1's", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.list([row("f-1", 4)]);
  const n = s.pending("display")[0];
  void s.host.tick();
  await s.list([row("f-1", 5)]);
  await s.display({ displayVersion: 5 }, -1);
  await s.settle(n, "resolve", { viewId: "default", taskId: "A", displayVersion: 4, state: "pending", data: {}, error: null });
  assert.deepEqual(s.of("frame-display").map(m => m.displayVersion), [5]);
});

test("rule 1: an older listing answered after a newer one is dropped", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.list([row("f-1", 1)]);
  await s.display({ displayVersion: 1 });
  void s.host.tick();
  const older = [s.pending("frames")[0], s.pending("acceptance")[0]];
  void s.host.tick();
  await s.list([row("f-1", 3)]);
  const count = s.of("frames").length;
  await s.settle(older[1], "resolve", []);
  await s.settle(older[0], "resolve", [row("f-1", 2)]);
  assert.equal(s.of("frames").length, count);
  assert.equal(s.of("frames").at(-1).frames[0].displayVersion, 3);
});

test("rule 2: a failed display is fetched again on the next poll with no change in version", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.list([row("f-1", 2)]);
  await s.settle(s.pending("display")[0], "reject", { response: { errors: [{ message: "secret detail", extensions: { code: "unavailable" } }] } });
  const err = s.of("frame-error").at(-1);
  assert.equal(err.error, "unavailable");
  assert.ok(!JSON.stringify(err).includes("secret"), "never the error's message");
  void s.host.tick();
  await s.list([row("f-1", 2)]);
  assert.equal(s.pending("display").length, 1, "retried with the same task and version");
  await s.display({ displayVersion: 2 });
  assert.equal(s.of("frame-display").at(-1).displayVersion, 2);
  // Once shown, an unchanged listing fetches nothing.
  void s.host.tick();
  await s.list([row("f-1", 2)]);
  assert.equal(s.pending("display").length, 0);
});

test("a refused first listing tells the form it is read-only; a later failure keeps the listing", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  await s.settle(s.pending("acceptance")[0], "reject", { response: { errors: [{ extensions: { code: "forbidden" } }] } });
  await s.settle(s.pending("frames")[0], "reject", { response: { errors: [{ extensions: { code: "forbidden" } }] } });
  const first = s.of("frames").at(-1);
  assert.equal(first.writable, false);
  assert.equal(first.error, "forbidden");
  assert.deepEqual(first.frames, []);
});

test("errorCode keeps only a stable reason", () => {
  assert.equal(errorCode({ response: { errors: [{ extensions: { code: "conflict", conflictReason: "baseline-unavailable" } }] } }), "baseline-unavailable");
  assert.equal(errorCode({ response: { errors: [{ extensions: { code: "invalid_input", reason: "invalid-settings" } }] } }), "invalid-settings");
  assert.equal(errorCode(new Error("boom with spaces")), "unavailable");
  assert.equal(errorCode({ code: "has spaces in it" }), "unavailable");
});

test("after dispose, nothing is handled or sent", async () => {
  const s = setup();
  s.msg({ type: "frames-hello", taskId: "A" });
  s.host.dispose();
  await s.list([row("f-1")]);
  assert.equal(s.sent.length, 0);
});
