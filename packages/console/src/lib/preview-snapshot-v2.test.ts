// Console Model · State · Spec, PR A3: State on the View's host protocol v2
// (graffiticode#559). The messages here are shaped as that View posts them.
import test from "node:test";
import assert from "node:assert/strict";
import { initialSnapshot, reduceSnapshot, viewOfSnapshot, type SnapshotState } from "./preview-snapshot";

const ORIGIN = "https://l0185.test";
const verified = (): SnapshotState =>
  reduceSnapshot(initialSnapshot("k"), { type: "origin", contextKey: "k", origin: { status: "verified", origin: ORIGIN } });
const feed = (s: SnapshotState, ...messages: unknown[]) =>
  messages.reduce<SnapshotState>((st, message, i) => reduceSnapshot(st, { type: "message", contextKey: "k", message, receivedAt: i }), s);

// The View's messages.
const status = (phase: string, extra: object = {}) => ({ type: "view-status", v: 2, phase, ...extra });
const updated = (data: unknown, editSeq: number, source: string, phase = "loaded") => ({ type: "data-updated", v: 2, data, version: 0, editSeq, source, phase });
const result = (outcome: string, editSeq: number, extra: object = {}) => ({ type: "update-result", v: 2, outcome, editSeq, ...extra });
const INITIAL = updated({}, 0, "initial", "loading");

test("each load phase has its own status", () => {
  const loading = viewOfSnapshot(feed(verified(), status("loading"), INITIAL));
  assert.deepEqual(loading, { status: "v2", headline: "loading", noAcceptedData: false, expiredAt: null });

  const loaded = viewOfSnapshot(feed(verified(), status("loading"), INITIAL, status("loaded", { editSeq: 0, data: { a: 1 }, errors: [] })));
  assert.deepEqual(loaded, { status: "v2", headline: "loaded", accepted: { editSeq: 0, data: { a: 1 }, errors: [], earlier: false }, noAcceptedData: false, expiredAt: null });

  const failed = viewOfSnapshot(feed(verified(), status("loading"), INITIAL, status("load-failed", { reason: "token expired" })));
  assert.deepEqual(failed, { status: "v2", headline: "load-failed", reason: "token expired", noAcceptedData: false, expiredAt: null });

  const expired = viewOfSnapshot(feed(verified(), status("loading"), status("loaded", { editSeq: 0, data: { a: 1 }, errors: [] }), { type: "data-expired", refreshAt: "2026-12-07T00:00:00.000Z" }));
  assert.equal(expired.status === "v2" && expired.expiredAt, "2026-12-07T00:00:00.000Z");
});

test("loaded with {} and with null are each an accepted empty value", () => {
  for (const data of [{}, null]) {
    const view = viewOfSnapshot(feed(verified(), status("loading"), INITIAL, status("loaded", { editSeq: 0, data, errors: [] })));
    assert.equal(view.status === "v2" && view.headline, "loaded", JSON.stringify(data));
    assert.deepEqual(view.status === "v2" && view.accepted, { editSeq: 0, data, errors: [], earlier: false });
  }
});

test("load-diagnostics accepts nothing, and the initial {} that follows is not promoted", () => {
  const errors = [{ message: "Error in HD operation", from: 3, to: 5 }];
  const s = feed(verified(), status("loading"), INITIAL, status("load-diagnostics", { errors }), updated({}, 0, "load", "load-diagnostics"));
  const view = viewOfSnapshot(s);
  assert.deepEqual(view, { status: "v2", headline: "load-diagnostics", errors, noAcceptedData: true, expiredAt: null });
  assert.equal(s.v2?.accepted, null);
});

test("a warning-only load is accepted, with its warnings", () => {
  const warnings = [{ message: "unused column", severity: "warning", from: -1, to: -1 }];
  const view = viewOfSnapshot(feed(verified(), status("loading"), status("loaded", { editSeq: 0, data: { a: 1 }, errors: warnings })));
  assert.deepEqual(view.status === "v2" && view.accepted, { editSeq: 0, data: { a: 1 }, errors: warnings, earlier: false });
});

const loadedA = () => feed(verified(), status("loading"), INITIAL, status("loaded", { editSeq: 0, data: { a: 1 }, errors: [] }), updated({ a: 1 }, 0, "load"));

test("an edit is pending until its result, then accepted", () => {
  const pending = feed(loadedA(), updated({ a: 2 }, 1, "edit"));
  assert.deepEqual(viewOfSnapshot(pending), {
    status: "v2",
    headline: "pending",
    edit: { label: "pending", editSeq: 1, data: { a: 2 } },
    accepted: { editSeq: 0, data: { a: 1 }, errors: [], earlier: true },
    noAcceptedData: false,
    expiredAt: null,
  });
  // The compiled echo (data-updated source "compiled") is not an acceptance; update-result is.
  const echoed = feed(pending, updated({ a: 2, total: 2 }, 1, "compiled"));
  assert.equal(viewOfSnapshot(echoed).status === "v2" && (viewOfSnapshot(echoed) as any).headline, "pending");
  const accepted = feed(echoed, result("accepted", 1, { data: { a: 2, total: 2 }, errors: [] }));
  assert.deepEqual(viewOfSnapshot(accepted), { status: "v2", headline: "accepted", accepted: { editSeq: 1, data: { a: 2, total: 2 }, errors: [], earlier: false }, noAcceptedData: false, expiredAt: null });
});

test("an edit with diagnostics, or a failed compile, is rejected and the last accepted data kept", () => {
  const errors = [{ message: "bad", from: 1, to: 2 }];
  const diag = viewOfSnapshot(feed(loadedA(), updated({ a: "x" }, 1, "edit"), result("diagnostics", 1, { errors })));
  assert.deepEqual(diag, {
    status: "v2",
    headline: "rejected",
    errors,
    edit: { label: "rejected", editSeq: 1, data: { a: "x" } },
    accepted: { editSeq: 0, data: { a: 1 }, errors: [], earlier: true },
    noAcceptedData: false,
    expiredAt: null,
  });
  const failed = viewOfSnapshot(feed(loadedA(), updated({ a: 2 }, 1, "edit"), result("failed", 1, { reason: "network down" })));
  assert.equal(failed.status === "v2" && failed.headline, "rejected");
  assert.equal(failed.status === "v2" && failed.reason, "network down");
  // A newer edit after a rejection is pending again.
  const again = viewOfSnapshot(feed(loadedA(), updated({ a: "x" }, 1, "edit"), result("diagnostics", 1, { errors }), updated({ a: 3 }, 2, "edit")));
  assert.equal(again.status === "v2" && again.headline, "pending");
});

test("an older acceptance or outcome never replaces a newer one", () => {
  const s = feed(loadedA(), updated({ a: 2 }, 1, "edit"), updated({ a: 3 }, 2, "edit"), result("accepted", 2, { data: { a: 3 }, errors: [] }));
  const stale = feed(s, result("accepted", 1, { data: { a: 2 }, errors: [] }), result("diagnostics", 1, { errors: [{ message: "old" }] }));
  assert.deepEqual(viewOfSnapshot(stale), viewOfSnapshot(s));
  // A later load (edit 0) never replaces an accepted edit.
  const reloaded = feed(s, status("loaded", { editSeq: 0, data: { a: 1 }, errors: [] }));
  assert.equal(reloaded.v2?.accepted?.editSeq, 2);
});

test("a pending edit after load-diagnostics says no data has been accepted", () => {
  const view = viewOfSnapshot(feed(verified(), status("loading"), status("load-diagnostics", { errors: [{ message: "bad" }] }), updated({ a: 2 }, 1, "edit")));
  assert.equal(view.status === "v2" && view.headline, "pending");
  assert.equal(view.status === "v2" && view.noAcceptedData, true);
  assert.equal(view.status === "v2" && view.accepted, undefined);
});

test("a failed load keeps earlier accepted data, labeled as earlier", () => {
  const view = viewOfSnapshot(feed(loadedA(), status("loading"), status("load-failed", { reason: "outage" })));
  assert.deepEqual(view, { status: "v2", headline: "load-failed", reason: "outage", accepted: { editSeq: 0, data: { a: 1 }, errors: [], earlier: true }, noAcceptedData: false, expiredAt: null });
});

test("a v1 form keeps the v1 view; v2 starts at the first v2 message", () => {
  const v1 = feed(verified(), { type: "data-updated", data: {} }, { type: "data-updated", data: { a: 1 } });
  assert.equal(v1.v2, null);
  assert.equal(viewOfSnapshot(v1).status, "reported");
  // A v1-shaped message in a v2 context still updates the raw report, and changes no v2 status.
  const mixed = feed(loadedA(), { type: "data-updated", data: { z: 9 } });
  assert.deepEqual(viewOfSnapshot(mixed), viewOfSnapshot(loadedA()));
  assert.deepEqual(mixed.reported?.data, { z: 9 });
});

test("malformed v2 messages change nothing", () => {
  const s = loadedA();
  for (const bad of [
    result("accepted", -1, { data: {} }),
    result("accepted", 1.5, { data: {} }),
    result("accepted", 3),
    result("bogus", 3),
    status("loaded"),
    status("bogus"),
    updated({ a: 2 }, Number.NaN, "edit"),
  ]) {
    assert.deepEqual(viewOfSnapshot(feed(s, bad)), viewOfSnapshot(s), JSON.stringify(bad));
  }
});

test("a load running again keeps earlier accepted data, labeled as earlier", () => {
  const view = viewOfSnapshot(feed(loadedA(), status("loading")));
  assert.deepEqual(view, { status: "v2", headline: "loading", accepted: { editSeq: 0, data: { a: 1 }, errors: [], earlier: true }, noAcceptedData: false, expiredAt: null });
});

// ---- frames: a new document in the same context ------------------------------
// Seen in production (L0180 pilot, 2026-12-09): docking DevTools switched the
// console to its stacked layout, which remounted the form iframe for the same
// item. The new document loaded afresh (edit 0) and numbered its edits from 1,
// but State kept the old document's "Edit #2 accepted" and ignored the new
// document's failed edit #1.

const frame = (s: SnapshotState, frameId: number) => reduceSnapshot(s, { type: "frame", contextKey: "k", frameId });
const feedFrame = (s: SnapshotState, frameId: number, ...messages: unknown[]) =>
  messages.reduce<SnapshotState>((st, message, i) => reduceSnapshot(st, { type: "message", contextKey: "k", message, receivedAt: i, frameId }), s);
const LOADED = status("loaded", { editSeq: 0, data: { q: 1 }, errors: [] });

const firstDocument = () =>
  feedFrame(frame(verified(), 1), 1,
    status("loading"), INITIAL, LOADED,
    updated({ q: 1, response: ["B"] }, 1, "edit"), result("accepted", 1, { data: { q: 1, response: ["B"] } }),
    updated({ q: 1, response: ["C"] }, 2, "edit"), result("accepted", 2, { data: { q: 1, response: ["C"] } }));

test("a new document in the same context starts State afresh, keeping the verified origin", () => {
  const before = viewOfSnapshot(firstDocument());
  assert.equal(before.status === "v2" && before.headline, "accepted");
  const remounted = frame(firstDocument(), 2);
  assert.equal(remounted.origin.status, "verified");
  assert.deepEqual(viewOfSnapshot(remounted), { status: "waiting", expiredAt: null });
  const loaded = viewOfSnapshot(feedFrame(remounted, 2, status("loading"), INITIAL, LOADED));
  assert.equal(loaded.status === "v2" && loaded.headline, "loaded");
  assert.deepEqual(loaded.status === "v2" && loaded.accepted, { editSeq: 0, data: { q: 1 }, errors: [], earlier: false });
});

test("the new document's edits are numbered from 1 again, and its failure is shown", () => {
  const s = feedFrame(frame(firstDocument(), 2), 2,
    status("loading"), INITIAL, LOADED,
    updated({ q: 1, response: ["A"] }, 1, "edit"), result("failed", 1, { reason: "Failed to fetch" }));
  const view = viewOfSnapshot(s);
  assert.equal(view.status === "v2" && view.headline, "rejected");
  assert.equal(view.status === "v2" && view.reason, "Failed to fetch");
  assert.deepEqual(view.status === "v2" && view.edit, { label: "rejected", editSeq: 1, data: { q: 1, response: ["A"] } });
  assert.deepEqual(view.status === "v2" && view.accepted, { editSeq: 0, data: { q: 1 }, errors: [], earlier: true });
});

test("a message from an older document is dropped after a newer one is announced", () => {
  const s = frame(firstDocument(), 2);
  const late = feedFrame(s, 1, result("accepted", 3, { data: { q: 1, response: ["A"] } }), updated({ stale: true }, 3, "edit"));
  assert.deepEqual(late, s);
  // An older announcement never displaces a newer document either.
  assert.deepEqual(frame(s, 1), s);
  assert.deepEqual(frame(s, 2), s);
});

test("a message from a newer document starts it even when its announcement was missed", () => {
  const s = feedFrame(firstDocument(), 3, status("loading"), INITIAL, LOADED);
  assert.equal(s.frameId, 3);
  const view = viewOfSnapshot(s);
  assert.equal(view.status === "v2" && view.headline, "loaded");
});

test("messages without a frame keep the earlier behavior", () => {
  const s = feed(verified(), status("loading"), LOADED, updated({ q: 2 }, 1, "edit"), result("accepted", 1, { data: { q: 2 } }));
  assert.equal(s.frameId, null);
  const view = viewOfSnapshot(s);
  assert.equal(view.status === "v2" && view.headline, "accepted");
});
