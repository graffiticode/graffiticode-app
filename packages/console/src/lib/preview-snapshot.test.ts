// Console Model · State · Spec, PR A1: the State inspector's snapshot store,
// message acceptance, preview identity and the compile gate.
import test from "node:test";
import assert from "node:assert/strict";
import {
  initialSnapshot,
  isInspectableMessage,
  previewContextKey,
  reduceSnapshot,
  shouldCompileFormData,
  viewOfSnapshot,
  type PreviewContext,
  type SnapshotState,
} from "./preview-snapshot";

const ctx: PreviewContext = { itemId: "item-1", taskId: "task-1", lang: "0185", connectionId: null, audience: "u1", previewRun: 0 };
const ORIGIN = "https://l0185.test";
const verified = (key: string): SnapshotState =>
  reduceSnapshot(initialSnapshot(key), { type: "origin", contextKey: key, origin: { status: "verified", origin: ORIGIN } });
const report = (s: SnapshotState, message: unknown, key = s.contextKey, receivedAt = 1000) =>
  reduceSnapshot(s, { type: "message", contextKey: key, message, receivedAt });

test("the context key separates copies of a task, viewers, connections and runs", () => {
  const key = previewContextKey(ctx);
  assert.equal(previewContextKey({ ...ctx }), key);
  for (const other of [
    { ...ctx, itemId: "item-2" },
    { ...ctx, audience: "u2" },
    { ...ctx, connectionId: "conn-1" },
    { ...ctx, previewRun: 1 },
    { ...ctx, taskId: "task-2" },
    { ...ctx, lang: "0184" },
  ]) {
    assert.notEqual(previewContextKey(other), key, JSON.stringify(other));
  }
});

test("nothing is inspected before the origin is verified, or when it can't be", () => {
  const key = previewContextKey(ctx);
  const pending = report(initialSnapshot(key), { type: "data-updated", data: { a: 1 } });
  assert.deepEqual(viewOfSnapshot(pending), { status: "verifying" });
  const failed = reduceSnapshot(initialSnapshot(key), { type: "origin", contextKey: key, origin: { status: "failed", reason: "403" } });
  assert.deepEqual(viewOfSnapshot(report(failed, { type: "data-updated", data: { a: 1 } })), { status: "unverified", reason: "403" });
});

test("reports are kept as reported, numbered, and an empty value is just a reported value", () => {
  const key = previewContextKey(ctx);
  let s = verified(key);
  assert.deepEqual(viewOfSnapshot(s), { status: "waiting", expiredAt: null });
  s = report(s, { type: "data-updated", data: {} }, key, 1);
  assert.deepEqual(viewOfSnapshot(s), { status: "reported", data: {}, seq: 1, receivedAt: 1, expiredAt: null });
  s = report(s, { type: "data-updated", data: { rows: [1, 2] } }, key, 2);
  assert.deepEqual(viewOfSnapshot(s), { status: "reported", data: { rows: [1, 2] }, seq: 2, receivedAt: 2, expiredAt: null });
  // Not a report: other message types, and data-updated without data.
  assert.equal(report(s, { type: "onload", data: { x: 1 } }), s);
  assert.equal(report(s, { type: "data-updated" }), s);
  assert.equal(report(s, null), s);
});

test("data-expired marks the presentation expired and keeps the report", () => {
  const key = previewContextKey(ctx);
  let s = report(verified(key), { type: "data-updated", data: { url: "signed" } });
  s = report(s, { type: "data-expired", refreshAt: "2026-12-07T12:00:00.000Z" });
  assert.equal(viewOfSnapshot(s).status, "reported");
  assert.equal((viewOfSnapshot(s) as any).expiredAt, "2026-12-07T12:00:00.000Z");
});

test("a late event for an old context is discarded, and a new context starts empty", () => {
  const oldKey = previewContextKey(ctx);
  const newKey = previewContextKey({ ...ctx, itemId: "item-2" });
  let s = report(verified(oldKey), { type: "data-updated", data: { a: 1 } });
  s = reduceSnapshot(s, { type: "context", contextKey: newKey });
  assert.deepEqual(viewOfSnapshot(s), { status: "verifying" });
  // The old iframe's origin and report arrive late: neither counts.
  s = reduceSnapshot(s, { type: "origin", contextKey: oldKey, origin: { status: "verified", origin: ORIGIN } });
  s = report(s, { type: "data-updated", data: { a: 2 } }, oldKey);
  assert.deepEqual(viewOfSnapshot(s), { status: "verifying" });
  // The same context again changes nothing.
  assert.equal(reduceSnapshot(s, { type: "context", contextKey: newKey }), s);
});

test("a message is inspectable only from the iframe's own window and the verified origin", () => {
  const frame = {};
  const other = {};
  const ok = { status: "verified" as const, origin: ORIGIN };
  assert.equal(isInspectableMessage({ source: frame, origin: ORIGIN }, { source: frame, origin: ok }), true);
  assert.equal(isInspectableMessage({ source: other, origin: ORIGIN }, { source: frame, origin: ok }), false);
  assert.equal(isInspectableMessage({ source: frame, origin: "https://evil.test" }, { source: frame, origin: ok }), false);
  assert.equal(isInspectableMessage({ source: null, origin: ORIGIN }, { source: null, origin: ok }), false);
  assert.equal(isInspectableMessage({ source: frame, origin: ORIGIN }, { source: frame, origin: { status: "pending" } }), false);
  assert.equal(isInspectableMessage({ source: frame, origin: ORIGIN }, { source: frame, origin: { status: "failed", reason: "x" } }), false);
});

test("form edits are compiled only for a window that asked for them", () => {
  const formData = { a: 1 };
  assert.equal(shouldCompileFormData({ hasTargetWindow: false, editorOrigin: null, formData }), false);
  assert.equal(shouldCompileFormData({ hasTargetWindow: true, editorOrigin: null, formData }), false);
  assert.equal(shouldCompileFormData({ hasTargetWindow: false, editorOrigin: "https://editor.test", formData }), false);
  assert.equal(shouldCompileFormData({ hasTargetWindow: true, editorOrigin: "https://editor.test", formData: {} }), false);
  assert.equal(shouldCompileFormData({ hasTargetWindow: true, editorOrigin: "https://editor.test", formData }), true);
});
