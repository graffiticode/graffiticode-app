// L0189 R1 slice 3: the acceptance log and frame records
// (graffiticode docs/l0189-r1-slice3-design.md).
//
// Acceptance log. On an item whose head language keeps one (ACCEPTANCE_LANGS),
// `acceptance: { seq, recent: [{ seq, taskId, contentRevision, at }] }` lists
// the revisions that were accepted, in commit order, the last RECENT_MAX kept.
// A revision is accepted when its compile answered with no diagnostics. An
// entry is appended only when its task ID differs from the newest entry's and
// its contentRevision is greater, so a revision superseded before it was
// accepted never is, and a write that leaves the task ID unchanged adds nothing.
//
// Frame records, users/{uid}/frames/{itemId}__{frameId}: one bound Figma frame's
// view, overrides, pins, baseline and acknowledgment. Its display version is
// `settings + acceptance.seq`, both only increasing.
import { db } from "./db.js";
import type { AuthArg } from "./types.js";
import { ConflictError, InvalidInputError, NotFoundError, requireFullAccount } from "./errors.js";
import { getBaseUrlForApi } from "./lib/api.js";
import { withApiIdentity } from "./lib/api-identity.js";
import { diagnosticsOf, unansweredOf } from "./lib/code-generation/repair-gate.js";

export const ACCEPTANCE_LANGS: readonly string[] = Object.freeze(["0189"]);
export const RECENT_MAX = 50;
// The bound on a verification or display compile: the plugin's own fetch
// gives up after 20 s, so nothing here waits longer.
export const limits = { compileTimeoutMs: 20_000 };

export type AcceptanceEntry = { seq: number; taskId: string; contentRevision: number; at: number };
export type Acceptance = { seq: number; recent: AcceptanceEntry[] };

const normalizeLang = (lang: unknown) => {
  const s = String(lang ?? "").replace(/^L/i, "");
  return /^\d+$/.test(s) ? s.padStart(4, "0") : s;
};
export const keepsAcceptance = (lang: unknown) => ACCEPTANCE_LANGS.includes(normalizeLang(lang));

export const acceptanceOf = (item: any): Acceptance => {
  const a = item?.acceptance;
  return {
    seq: Number.isInteger(a?.seq) ? a.seq : 0,
    recent: Array.isArray(a?.recent) ? a.recent.filter((e: any) => e && typeof e.taskId === "string") : [],
  };
};
const newest = (a: Acceptance): AcceptanceEntry | null => a.recent.length ? a.recent[a.recent.length - 1] : null;

// The `acceptance` field after accepting `taskId` at `contentRevision`, or null
// when the ordering rule adds nothing. Pure: callers write it in their own
// transaction.
export function appendAcceptance(item: any, taskId: string, contentRevision: number, at: number): Acceptance | null {
  if (!keepsAcceptance(item?.lang) || !taskId) return null;
  const a = acceptanceOf(item);
  const last = newest(a);
  if (last && (last.taskId === taskId || contentRevision <= last.contentRevision)) return null;
  const seq = a.seq + 1;
  return { seq, recent: [...a.recent, { seq, taskId, contentRevision, at }].slice(-RECENT_MAX) };
}

// A copied item (share, claim) starts with an empty log: the source's entries
// were accepted under another item and owner.
export function withoutAcceptance<T extends Record<string, any>>(fields: T): Omit<T, "acceptance"> {
  const { acceptance: _sourceLog, ...rest } = fields;
  return rest;
}

// Whether the item's current task ID is its newest accepted revision.
export function currentIsAccepted(item: any): boolean {
  const last = newest(acceptanceOf(item));
  return !!last && typeof item?.taskId === "string" && last.taskId === item.taskId;
}

// ---- Verification -------------------------------------------------------------

export type Verdict = { accepted: true } | { accepted: false; why: "rejected" | "unverified" };

async function apiJson(auth: AuthArg, path: string, init: { method: "GET" | "POST"; body?: unknown }) {
  try {
    const res = await fetch(`${getBaseUrlForApi()}${path}`, {
      method: init.method,
      // The token goes in the Authorization header, never the URL.
      headers: await withApiIdentity({ authorization: auth.token, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) }, { path: path.split("?")[0] }),
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(limits.compileTimeoutMs),
    });
    let body: any = null;
    try { body = await res.json(); } catch { return { status: res.status, body: null, lost: true }; }
    return { status: res.status, body, lost: false };
  } catch {
    return { status: 0, body: null, lost: true };
  }
}

// A compile's verdict: accepted on a 200 with no diagnostics; rejected when the
// program's own diagnostics came back; unverified when the request failed, so
// trying again can help.
export function verdictOf(answer: { status: number; body: any; lost: boolean }): Verdict {
  if (answer.lost || answer.status === 0 || !answer.body || typeof answer.body !== "object") return { accepted: false, why: "unverified" };
  if (unansweredOf(answer.body)) return { accepted: false, why: "unverified" };
  if (answer.status !== 200) return { accepted: false, why: answer.status >= 500 || answer.status === 429 ? "unverified" : "rejected" };
  return diagnosticsOf(answer.body).length === 0 ? { accepted: true } : { accepted: false, why: "rejected" };
}

export async function verifyTask(auth: AuthArg, taskId: string): Promise<Verdict> {
  return verdictOf(await apiJson(auth, `/data?id=${encodeURIComponent(taskId)}`, { method: "GET" }));
}

const itemRefOf = (auth: AuthArg, itemId: string) => db().doc(`users/${auth.uid}/items/${itemId}`);

// Verifies the item's current revision (or `expectedTaskId`, which must still
// be current) and, if it is accepted, appends it in a transaction fenced on the
// item: a newer save wins. Never throws: a failure leaves the content as saved
// and the revision unaccepted. The direct save, restore and create paths await
// it after committing; softwareFrame runs it as the repair.
export async function acceptCurrent(auth: AuthArg, itemId: string, expectedTaskId?: string): Promise<Verdict | null> {
  try {
    const ref = itemRefOf(auth, itemId);
    const item = (await ref.get()).data();
    if (!item || !keepsAcceptance(item.lang) || typeof item.taskId !== "string" || !item.taskId) return null;
    if (expectedTaskId && item.taskId !== expectedTaskId) return null;
    if (currentIsAccepted(item)) return { accepted: true };
    // The revision verified is this task ID at this contentRevision: a later write
    // of the same task ID (B, C, B) is another revision, with its own verification.
    const taskId = item.taskId;
    const contentRevision = item.contentRevision ?? 0;
    const verdict = await verifyTask(auth, taskId);
    if (!verdict.accepted) return verdict;
    await db().runTransaction(async (tx) => {
      const fresh = (await tx.get(ref)).data();
      if (!fresh || fresh.taskId !== taskId || (fresh.contentRevision ?? 0) !== contentRevision) return;
      const next = appendAcceptance(fresh, taskId, contentRevision, Date.now());
      if (next) tx.update(ref, { acceptance: next });
    });
    return verdict;
  } catch (err) {
    console.error("acceptCurrent()", "item", itemId, err instanceof Error ? err.name : "error");
    return { accepted: false, why: "unverified" };
  }
}

// ---- Frame records -------------------------------------------------------------

export type FrameState = "pending-acceptance" | "render-error" | "current" | "pending";
export type Pins = Record<string, [number, number]>;
export type Overrides = { level?: string; expand?: string[]; collapse?: string[]; show?: string[] };
export type FrameRecord = {
  itemId: string; frameId: string; viewId: string;
  overrides: Record<string, Overrides>; pins: Pins;
  baseline: null | { taskId: string };
  settings: number; bindSeq: number;
  location?: { fileKey?: string; nodeId?: string };
  ack?: { viewId: string; taskId: string; displayVersion: number; at: number; error?: string };
  createdAt: number; updatedAt: number;
};

const FRAME_ID = /^[A-Za-z0-9-]{8,64}$/;
const MODULE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const VIEW_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const LEVELS = ["MODULE", "FUNCTION"];

const framePath = (auth: AuthArg, itemId: string, frameId: string) => `users/${auth.uid}/frames/${itemId}__${frameId}`;

function assertFrameId(frameId: unknown): asserts frameId is string {
  if (typeof frameId !== "string" || !FRAME_ID.test(frameId)) throw new InvalidInputError("frameId must be 8–64 letters, digits or hyphens.", "invalid-frame-id");
}

export function validPins(pins: unknown): Pins {
  if (pins === undefined || pins === null) return {};
  if (typeof pins !== "object" || Array.isArray(pins)) throw new InvalidInputError("pins must be an object of module id to [x, y].", "invalid-pins");
  const out: Pins = {};
  for (const [id, p] of Object.entries(pins as Record<string, unknown>)) {
    // Figma positions can be fractional; the language normalizes finite numbers
    // (language design §10), so any finite coordinate is passed through.
    if (!MODULE_ID.test(id) || !Array.isArray(p) || p.length !== 2 || !p.every(n => typeof n === "number" && Number.isFinite(n))) {
      throw new InvalidInputError(`pin ${JSON.stringify(id).slice(0, 80)} must be [x, y] finite numbers.`, "invalid-pins");
    }
    out[id] = [p[0] as number, p[1] as number];
  }
  return out;
}

export function validOverrides(o: unknown): Overrides {
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new InvalidInputError("overrides must be an object.", "invalid-overrides");
  const out: Overrides = {};
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (k === "level") {
      if (typeof v !== "string" || !LEVELS.includes(v)) throw new InvalidInputError(`level must be one of ${LEVELS.join(", ")}.`, "invalid-overrides");
      out.level = v;
    } else if (k === "expand" || k === "collapse" || k === "show") {
      if (!Array.isArray(v) || !v.every(x => typeof x === "string" && MODULE_ID.test(x))) throw new InvalidInputError(`${k} must be a list of ids.`, "invalid-overrides");
      out[k] = v as string[];
    } else {
      throw new InvalidInputError(`unknown override ${JSON.stringify(k).slice(0, 40)}.`, "invalid-overrides");
    }
  }
  return out;
}

const samePins = (a: Pins, b: Pins) => {
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k][0] === b[k][0] && a[k][1] === b[k][1]);
};

export const displayVersionOf = (frame: Pick<FrameRecord, "settings">, item: any) => frame.settings + acceptanceOf(item).seq;

// The revision a frame displays: the item's newest accepted entry.
export const displayedTaskOf = (item: any): string | null => newest(acceptanceOf(item))?.taskId ?? null;

// The frame's baseline: { taskId } or null (no change list), or an error code
// when its named baseline is no longer in the log.
export function baselineOf(frame: FrameRecord, item: any): { taskId: string | null; error?: "baseline-unavailable" } {
  const a = acceptanceOf(item);
  if (frame.baseline?.taskId) {
    return a.recent.some(e => e.taskId === frame.baseline!.taskId) ? { taskId: frame.baseline.taskId } : { taskId: null, error: "baseline-unavailable" };
  }
  if (a.seq <= frame.bindSeq || a.recent.length < 2) return { taskId: null };
  return { taskId: a.recent[a.recent.length - 2].taskId };
}

// The frame's state, first match wins: a current revision that isn't accepted,
// then a render error, then an acknowledgment of exactly what would be served.
export function frameStateOf(frame: FrameRecord, item: any): FrameState {
  if (!currentIsAccepted(item)) return "pending-acceptance";
  if (frame.ack?.error) return "render-error";
  const ack = frame.ack;
  if (ack && ack.viewId === frame.viewId && ack.taskId === displayedTaskOf(item) && ack.displayVersion === displayVersionOf(frame, item)) return "current";
  return "pending";
}

async function ownedSoftwareItem(auth: AuthArg, itemId: string) {
  requireFullAccount(auth, "frames");
  if (typeof itemId !== "string" || !itemId) throw new InvalidInputError("itemId is required.", "invalid-item-id");
  const item = (await itemRefOf(auth, itemId).get()).data();
  if (!item) throw new NotFoundError(`Item not found: ${itemId}`);
  if (!keepsAcceptance(item.lang)) throw new InvalidInputError("This item is not a software view.", "not-software-view");
  return item;
}

function newFrame(itemId: string, frameId: string, bindSeq: number, now: number): FrameRecord {
  return { itemId, frameId, viewId: "default", overrides: {}, pins: {}, baseline: null, settings: 0, bindSeq, createdAt: now, updatedAt: now };
}

// Repairs, then binds: the binding point is the acceptance seq after the repair,
// so a new frame starts with no default baseline.
export async function bindFrame(auth: AuthArg, itemId: string, frameId: string): Promise<{ frame: FrameRecord; item: any }> {
  assertFrameId(frameId);
  await ownedSoftwareItem(auth, itemId);
  await acceptCurrent(auth, itemId);
  const itemRef = itemRefOf(auth, itemId);
  const frameRef = db().doc(framePath(auth, itemId, frameId));
  return db().runTransaction(async (tx) => {
    const item = (await tx.get(itemRef)).data();
    if (!item) throw new NotFoundError(`Item not found: ${itemId}`);
    const snap = await tx.get(frameRef);
    if (snap.exists) return { frame: snap.data() as FrameRecord, item };
    const frame = newFrame(itemId, frameId, acceptanceOf(item).seq, Date.now());
    tx.create(frameRef, frame);
    return { frame, item };
  });
}

export type SoftwareFrameDisplay = {
  viewId: string; taskId: string | null; displayVersion: number; state: FrameState;
  data: unknown | null; error: string | null;
};

// The input the interpreter receives for a frame (language design §10).
export function frameInput(frame: FrameRecord, baseline: { taskId: string; snapshot: unknown; nodes: unknown; edges: unknown } | null) {
  return {
    view: frame.viewId,
    overrides: frame.overrides[frame.viewId] ?? {},
    pins: frame.pins,
    ...(baseline ? { baseline } : {}),
  };
}

// softwareFrame: repair, bind if new, then the display computed for exactly the
// view, displayed task and display version returned with it.
export async function softwareFrame(auth: AuthArg, itemId: string, frameId: string): Promise<SoftwareFrameDisplay> {
  const { frame, item } = await bindFrame(auth, itemId, frameId);
  const taskId = displayedTaskOf(item);
  const out = { viewId: frame.viewId, taskId, displayVersion: displayVersionOf(frame, item), state: frameStateOf(frame, item) };
  if (!taskId) return { ...out, data: null, error: "no-accepted-revision" };
  const b = baselineOf(frame, item);
  if (b.error) return { ...out, data: null, error: b.error };
  let baseline = null;
  if (b.taskId) {
    // The baseline's source graph before view filtering: every node and the
    // program's edges, from its no-input compile (cached by the api).
    const got = await apiJson(auth, `/data?id=${encodeURIComponent(b.taskId)}`, { method: "GET" });
    // GET /data answers { status, data: { data: <model>, errors } }.
    const m = got.status === 200 ? got.body?.data?.data : null;
    if (!m || !Array.isArray(m.nodes) || !Array.isArray(m.edges)) return { ...out, data: null, error: "baseline-unavailable" };
    baseline = { taskId: b.taskId, snapshot: m.snapshot, nodes: m.nodes, edges: m.edges };
  }
  const answer = await apiJson(auth, "/compile", { method: "POST", body: { id: taskId, data: frameInput(frame, baseline) } });
  const verdict = verdictOf(answer);
  if ("why" in verdict) return { ...out, data: null, error: verdict.why === "rejected" ? "display-rejected" : "display-unavailable" };
  return { ...out, data: answer.body?.data?.data ?? null, error: null };
}

export async function acknowledgeFrame(auth: AuthArg, args: {
  itemId: string; frameId: string; viewId: string; taskId: string; displayVersion: number;
  error?: string | null; fileKey?: string | null; nodeId?: string | null; pins?: unknown;
}): Promise<{ state: FrameState; pinsApplied: boolean }> {
  assertFrameId(args.frameId);
  await ownedSoftwareItem(auth, args.itemId);
  if (typeof args.viewId !== "string" || typeof args.taskId !== "string" || !Number.isInteger(args.displayVersion)) {
    throw new InvalidInputError("viewId, taskId and displayVersion are required.", "invalid-ack");
  }
  const pins = validPins(args.pins);
  const itemRef = itemRefOf(auth, args.itemId);
  const frameRef = db().doc(framePath(auth, args.itemId, args.frameId));
  return db().runTransaction(async (tx) => {
    const item = (await tx.get(itemRef)).data();
    const snap = await tx.get(frameRef);
    if (!item || !snap.exists) throw new NotFoundError("Frame not bound; fetch it with softwareFrame first.");
    const frame = snap.data() as FrameRecord;
    const now = Date.now();
    const ack: FrameRecord["ack"] = { viewId: args.viewId, taskId: args.taskId, displayVersion: args.displayVersion, at: now };
    if (args.error) ack.error = String(args.error).slice(0, 500);
    const writes: Record<string, unknown> = { ack, updatedAt: now };
    if (args.fileKey || args.nodeId) writes.location = { ...(args.fileKey ? { fileKey: String(args.fileKey).slice(0, 128) } : {}), ...(args.nodeId ? { nodeId: String(args.nodeId).slice(0, 64) } : {}) };
    // An acknowledgment's pins apply only while its display version is current:
    // an older one may predate an unpin or a reflow.
    let pinsApplied = false;
    const next = { ...frame, ack };
    if (Object.keys(pins).length && args.displayVersion === displayVersionOf(frame, item)) {
      const merged = { ...frame.pins, ...pins };
      if (!samePins(merged, frame.pins)) {
        writes.pins = merged;
        writes.settings = frame.settings + 1;
        next.pins = merged; next.settings = frame.settings + 1;
        pinsApplied = true;
      }
    }
    tx.update(frameRef, writes);
    return { state: frameStateOf(next, item), pinsApplied };
  });
}

export type FrameSettings = { viewId?: string; overrides?: unknown; baseline?: string | null; unpin?: string; reflow?: boolean; reset?: boolean };

export async function setSoftwareFrame(auth: AuthArg, itemId: string, frameId: string, settings: FrameSettings) {
  assertFrameId(frameId);
  await ownedSoftwareItem(auth, itemId);
  if (!settings || typeof settings !== "object") throw new InvalidInputError("settings must be an object.", "invalid-settings");
  const itemRef = itemRefOf(auth, itemId);
  const frameRef = db().doc(framePath(auth, itemId, frameId));
  return db().runTransaction(async (tx) => {
    const item = (await tx.get(itemRef)).data();
    const snap = await tx.get(frameRef);
    if (!item || !snap.exists) throw new NotFoundError("Frame not bound; fetch it with softwareFrame first.");
    const frame = { ...(snap.data() as FrameRecord) };
    const before = JSON.stringify([frame.viewId, frame.overrides, frame.pins, frame.baseline]);
    if (settings.viewId !== undefined) {
      if (typeof settings.viewId !== "string" || !VIEW_ID.test(settings.viewId)) throw new InvalidInputError("viewId is not a view id.", "invalid-settings");
      frame.viewId = settings.viewId;
    }
    if (settings.overrides !== undefined) frame.overrides = { ...frame.overrides, [frame.viewId]: validOverrides(settings.overrides) };
    if (settings.reset) { const o = { ...frame.overrides }; delete o[frame.viewId]; frame.overrides = o; }
    if (settings.baseline !== undefined) {
      if (settings.baseline === null) frame.baseline = null;
      else if (typeof settings.baseline === "string" && acceptanceOf(item).recent.some(e => e.taskId === settings.baseline)) frame.baseline = { taskId: settings.baseline };
      else throw new ConflictError("baseline-unavailable", "That baseline is not an accepted revision of this item.");
    }
    if (settings.unpin !== undefined) {
      if (typeof settings.unpin !== "string") throw new InvalidInputError("unpin takes a module id.", "invalid-settings");
      const p = { ...frame.pins }; delete p[settings.unpin]; frame.pins = p;
    }
    if (settings.reflow) frame.pins = {};
    const changed = JSON.stringify([frame.viewId, frame.overrides, frame.pins, frame.baseline]) !== before;
    if (changed) {
      frame.settings += 1;
      frame.updatedAt = Date.now();
      tx.update(frameRef, { viewId: frame.viewId, overrides: frame.overrides, pins: frame.pins, baseline: frame.baseline, settings: frame.settings, updatedAt: frame.updatedAt });
    }
    return { ...frame, displayVersion: displayVersionOf(frame, item), state: frameStateOf(frame, item) };
  });
}

export async function softwareFrames(auth: AuthArg, itemId: string) {
  const item = await ownedSoftwareItem(auth, itemId);
  const snap = await db().collection(`users/${auth.uid}/frames`).where("itemId", "==", itemId).get();
  return snap.docs.map(d => {
    const frame = d.data() as FrameRecord;
    return { ...frame, displayVersion: displayVersionOf(frame, item), state: frameStateOf(frame, item), displayedTaskId: displayedTaskOf(item) };
  });
}

// The item's acceptance log, newest last, for the form's baseline picker
// (slice 5, docs/l0189-r1-slice5-design.md D2). Reads only: no repair.
export async function softwareAcceptance(auth: AuthArg, itemId: string): Promise<{ seq: number; taskId: string; at: number }[]> {
  const item = await ownedSoftwareItem(auth, itemId);
  return acceptanceOf(item).recent.map(({ seq, taskId, at }) => ({ seq, taskId, at }));
}

// For tests and callers that hold a transaction: the writes that accept a
// revision committed in that same transaction.
export const acceptanceWrites = (item: any, taskId: string, contentRevisionAfter: number, at: number) => {
  const next = appendAcceptance(item, taskId, contentRevisionAfter, at);
  return next ? { acceptance: next } : {};
};
