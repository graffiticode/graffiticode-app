// Moved from pages/api/resolvers.ts (Phase 1: untangle inside the console).
import { randomUUID } from "crypto";
import { assertCanAuthor } from "./access.js";
import { compileThroughConnection, getCommand, postCommandAnswer, recompileTask } from "./lib/task-api.js";
import { coreConfig } from "./config.js";
import { createPublication, deletePublication, PublicationError } from "./lib/publications.js";
import { isConnectableLang, programSavesToItemBank } from "./lib/connectable.js";
import { resolveCurrentConnection, currentConnectionId, saveWriteKey } from "./lib/current-connection.js";
import { reconcileSave } from "./lib/policy-client.js";
import { describeReconcile, itemWriteFields, reconcileTarget } from "./lib/write-errors.js";
import { db } from "./db.js";
import { getItem } from "./items.js";
import type { AuthArg } from "./types.js";
import { requireFullAccount } from "./errors.js";
import { firstPublicFailure, isReason, outcomeOf, publicFailureOf, recoveryOf, type CommandOutcome, type PublicFailure, type Recovery } from "./lib/public-error.js";

export type LastWrite = {
  taskId: string;
  connectionId: string | null;
  // skipped: the program saves to the item bank, but there was no current
  // connection to write through (message "no-connection").
  // none: the api said the program has no external effects (`no-effects`: a
  // preview, with no save); it was compiled through the connection for its
  // preview and nothing was written. Not a successful write.
  status: "ok" | "failed" | "skipped" | "none";
  message?: string;
  at: number;
  // The idempotency key this attempt used (capability W5): reconciliation
  // checks exactly this save, never one found by deriving a key again.
  idempotencyKey?: string;
  // The latest check of an uncertain or partial save against the item bank.
  reconcile?: { verdict: "applied" | "unresolved" | "too-early" | "refused" | "partial"; text: string; at: number };
  // Set when a check confirmed the save, which turned it into a success.
  confirmed?: boolean;
  // Error handling 3a: why a write failed, as the api reported it (a
  // registered reason), and what may safely be done next. Recorded on new
  // failed writes only; older records have neither, and `message` stays.
  reason?: string;
  recovery?: Recovery;
  // Error handling step 4b: the command's recorded outcome (Policy's status),
  // when the api reported one for this write. It, not the message, tells a
  // partial save from a pending one. Failed writes only; older records and
  // writes that ran no command (a legacy compile) have none.
  outcome?: CommandOutcome;
};

// A stored message is display text, not a log: keep the item doc small.
export const LAST_WRITE_MESSAGE_LIMIT = 1000;

// Keep each error's reason code (FAIL-01) beside its message, so
// lib/write-errors.ts can explain refusals whose wording doesn't name it.
export const errorMessages = (errors: unknown[]) =>
  errors.map((e: any) => {
    if (typeof e === "string") return e;
    const message = e?.message ?? JSON.stringify(e);
    return typeof e?.code === "string" && e.code && !message.includes(e.code) ? `${message} (${e.code})` : message;
  }).join("; ");

/**
 * Every save writes. A new program version of a connectable item runs through
 * the user's current connection (lib/current-connection.ts), which is what
 * executes its protected calls — its item-bank saves included — and stores the
 * result views show. Called only when a taskId is new or changed, after it has
 * landed, and awaited (Cloud Run throttles background work).
 *
 * Never fails the save: the outcome is recorded on the item as `lastWrite`, and
 * retryItemWrite repeats it. The idempotency key is derived from (item, task,
 * connection), so a re-save of the same program or a retry after a lost
 * response never writes twice. `fresh` (recompileItem) uses a new key instead:
 * the owner asked to run it again, so it writes again.
 *
 * Returns null when nothing is written: free plan, a language without
 * connections, no current connection, or a system account. With no current
 * connection, a save whose program asks to write to the item bank (`code`, the
 * version's parsed program, contains save-to-itembank) records a `skipped`
 * lastWrite instead, so the editor says the item bank was not written; other
 * programs only preview, as before, and record nothing. The system accounts
 * are the shared trial account (FREE_PLAN_UID: bronze/free items; also caught
 * by the freePlan flag) and the eval account (EVAL_UID: sweeps and evals).
 * Their items must never reach an external service, even if one of them holds
 * a connection.
 */
export async function writeThroughCurrentConnection({ auth, itemId, lang, taskId, fresh = false, code }: {
  auth: AuthArg;
  itemId: string;
  lang: string;
  taskId: string;
  fresh?: boolean;
  // The saved version's parsed program; only saves pass it (see above).
  code?: unknown;
}): Promise<LastWrite | null> {
  if (auth.freePlan || !taskId || !isConnectableLang(lang)) return null;
  const systemUids = [process.env.FREE_PLAN_UID, process.env.EVAL_UID].filter(Boolean);
  if (systemUids.includes(auth.uid)) return null;
  let connectionId: string | null;
  try {
    connectionId = (await resolveCurrentConnection({ auth, lang }))?.connectionId ?? null;
  } catch (err) {
    return recordLastWrite({ auth, itemId, taskId, connectionId: null, message: `Could not look up your connections: ${err?.message ?? err}` });
  }
  if (!connectionId) {
    return programSavesToItemBank(code)
      ? recordLastWrite({ auth, itemId, taskId, connectionId: null, message: "no-connection", status: "skipped" })
      : null;
  }
  const idempotencyKey = fresh ? `recompile:${randomUUID()}` : saveWriteKey({ itemId, taskId, connectionId });
  // One save arrives as two simultaneous updateItem calls. The second would
  // reach the broker while the first is in flight and come back "uncertain";
  // instead it waits for the first and reports its outcome. (Per process;
  // recordLastWrite covers a duplicate that lands on another instance.)
  const pending = inFlightWrites.get(idempotencyKey);
  if (pending) return pending;
  const write = performWrite({ auth, itemId, taskId, connectionId, idempotencyKey })
    .finally(() => inFlightWrites.delete(idempotencyKey));
  inFlightWrites.set(idempotencyKey, write);
  return write;
}

export const inFlightWrites = new Map<string, Promise<LastWrite>>();

export async function performWrite({ auth, itemId, taskId, connectionId, idempotencyKey }: {
  auth: AuthArg;
  itemId: string;
  taskId: string;
  connectionId: string;
  idempotencyKey: string;
}): Promise<LastWrite> {
  const { message, reason, recovery, outcome, effects } = await sendWriteOutcome({ token: auth.token, taskId, connectionId, idempotencyKey });
  return recordLastWrite({ auth, itemId, taskId, connectionId, message, idempotencyKey, reason, recovery, outcome, ...(effects === "none" ? { status: "none" as const } : {}) });
}

// Refusals of POST /command that mean "this isn't a command": a chain with no
// write (a preview), a language whose saves aren't commands, or an api without
// a legacy handler for a key the legacy path holds. Each is compiled through
// the connection instead, as before C6. Only `no-effects` says nothing is
// written: that compile produces the preview, and a success is reported as
// no effects (`effects: "none"`), never as a write. The others may still
// write through the compile, and report its outcome as before.
const NOT_A_COMMAND = new Set(["no-effects", "commands-not-enabled", "legacy-protocol"]);

// How long a save waits for a command another request is running (a duplicate
// of an in-flight save), between reads of its status: about 30 s in all.
export const COMMAND_POLL_MS = [500, 1000, 2000, 4000, 8000, 8000, 8000];

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// D-4: the api refused version 2 as unsupported: its NONBLOCKING_COMMANDS is
// off, or it was rolled back to a revision without version 2. The api refuses
// it before reading or allocating anything, so the same save is sent once
// more as version 1. Only this explicit answer falls back: a transport
// failure, a 5xx or any other refusal is the save's outcome, as before.
const versionUnsupported = ({ httpStatus, body }: { httpStatus: number; body: any }) =>
  httpStatus === 400 && body?.status === "error" && body?.error?.reason === "command-version-unsupported";

// A command's outcome as a write message: null when it completed. Any other
// outcome reads as the compile bridge reports it (api commands/bridge.js), so
// lib/write-errors.ts explains it the same way and the partial and uncertain
// ones stay checkable (reconcileItemWrite, by this save's key).
// A command Policy refused at admission carries the refusal's `reason`
// (not-granted, connection-disabled, ...): it reads as a refused compile did,
// so the explanation names the cause.
const commandMessage = ({ outcome, statusUrl, reason }: { outcome: string; statusUrl?: string; reason?: string }) =>
  outcome === "completed"
    ? null
    : reason
      ? `Error: permission denied (${reason})`
      : errorMessages([{ message: `Error: the command is ${outcome}${statusUrl ? `, read it at ${statusUrl}` : ""}`, code: "command-not-completed" }]);

// Sends one write through a connection and returns its outcome as a message
// (null for success). Persists nothing and never throws: a transport failure
// is an outcome too. The generation outbox (effects.ts) records the result in
// a transaction fenced on its own lease; performWrite records it directly.
//
// A write is a command (C6, D3): POST /command with the save's key. A chain
// the api says isn't a command (a preview, a language without commands) and a
// key the legacy path already holds (a save from before commands, which stays
// legacy) compile through the connection as before; the legacy key's compile
// replays its recorded receipts and writes nothing again.
// With NONBLOCKING_WRITES=on (config `nonblockingWrites`, off by default) the
// command is submitted as contract version 2 (D-4): the api answers 202
// `pending`, and the command is read at its status URL within the same
// polling budget as a version-1 command still pending. Status reads never
// carry a version. This is the version only: moving saves to the save-head
// routes is M1's, behind SAVE_HEADS.
export async function sendWrite(args: {
  token: string;
  taskId: string;
  connectionId: string;
  idempotencyKey: string;
}): Promise<string | null> {
  return (await sendWriteOutcome(args)).message;
}

// sendWrite's outcome with what the api said about it (error handling 3a):
// `message` exactly as sendWrite returns it, and for a failure the reason and
// recovery the api reported, when it reported them in their shape: a refusal's
// error body, a command's `failure` (or, still pending after the polls, its
// `pendingReason`), or a compile's first diagnostic that carries them. A
// transport failure reports neither.
// `outcome` is the command's recorded outcome when the api reported one: a
// command's answer, or a bridged compile's `command.outcome`.
// `effects: "none"`: the api said the program writes nothing (`no-effects`)
// and its preview compile succeeded; `message` is null, and nothing was written.
export type WriteOutcome = { message: string | null; outcome?: CommandOutcome; effects?: "none" } & PublicFailure;
export async function sendWriteOutcome({ token, taskId, connectionId, idempotencyKey }: {
  token: string;
  taskId: string;
  connectionId: string;
  idempotencyKey: string;
}): Promise<WriteOutcome> {
  try {
    const request = { authToken: token, id: taskId, connectionId, idempotencyKey };
    const nonblocking = coreConfig().nonblockingWrites;
    let answered = await postCommandAnswer({ ...request, version: nonblocking ? 2 : 1 });
    if (nonblocking && versionUnsupported(answered)) answered = await postCommandAnswer(request);
    const resp = answered.body;
    const reason = resp?.error?.reason;
    const legacy = resp?.status === "success" && resp.data?.protocol === "legacy";
    if (legacy || NOT_A_COMMAND.has(reason)) {
      const compiled = await sendCompile({ token, taskId, connectionId, idempotencyKey });
      return !legacy && reason === "no-effects" && compiled.message === null ? { ...compiled, effects: "none" } : compiled;
    }
    if (resp?.status !== "success") {
      const message = reason ? `Error: permission denied (${reason})` : errorMessages([resp?.error ?? "command failed"]);
      return { message, ...publicFailureOf(resp?.error) };
    }
    let answer = resp.data;
    for (const wait of COMMAND_POLL_MS) {
      if (answer?.outcome !== "pending") break;
      await sleep(wait);
      const read = await getCommand({ authToken: token, statusUrl: answer.statusUrl });
      if (read?.status !== "success") break;
      answer = read.data;
    }
    const message = commandMessage(answer ?? { outcome: "uncertain" });
    if (message === null) return { message };
    const outcome = outcomeOf(answer?.outcome);
    // A refused admission names only its reason, as before 2f.
    return {
      message,
      ...firstPublicFailure([answer?.failure, answer?.pendingReason, isReason(answer?.reason) ? { reason: answer.reason } : null]),
      ...(outcome ? { outcome } : {}),
    };
  } catch (err) {
    return { message: `Write failed: ${err?.message ?? err}` };
  }
}

// The write as a compile through the connection (today's envelope).
async function sendCompile({ token, taskId, connectionId, idempotencyKey }: {
  token: string;
  taskId: string;
  connectionId: string;
  idempotencyKey: string;
}): Promise<WriteOutcome> {
  const resp = await compileThroughConnection({ authToken: token, id: taskId, connectionId, idempotencyKey });
  const errors = [
    ...(Array.isArray(resp?.data?.errors) ? resp.data.errors : []),
    ...(Array.isArray(resp?.errors) ? resp.errors : []),
  ];
  if (resp?.status !== "success" && errors.length === 0) {
    errors.push(resp?.error ?? `compile ${resp?.status ?? "failed"}`);
  }
  if (!errors.length) return { message: null };
  // A compile the api ran as a command (the bridge) names the command's
  // recorded outcome; a legacy compile names none.
  const outcome = outcomeOf(resp?.data?.command?.outcome);
  return { message: errorMessages(errors), ...firstPublicFailure(errors), ...(outcome ? { outcome } : {}) };
}

// A failed write keeps its reason and recovery when the api reported them in
// their shape (checked again here: nothing else is stored). A success, a skip
// or no effects has neither.
export function buildLastWrite({ taskId, connectionId, message, status, idempotencyKey, reason, recovery, outcome, at = Date.now() }: {
  taskId: string;
  connectionId: string | null;
  message: string | null;
  status?: "skipped" | "none";
  idempotencyKey?: string | null;
  reason?: string;
  recovery?: Recovery;
  outcome?: unknown;
  at?: number;
}): LastWrite {
  const resolved = status ?? (message === null ? "ok" : "failed");
  const checkedRecovery = resolved === "failed" ? recoveryOf(recovery) : null;
  // Only a failure records an outcome, and only one of the shape.
  const checkedOutcome = resolved === "failed" ? outcomeOf(outcome) : null;
  return {
    taskId,
    connectionId,
    status: resolved,
    ...(message === null ? {} : { message: message.slice(0, LAST_WRITE_MESSAGE_LIMIT) }),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(resolved === "failed" && isReason(reason) ? { reason } : {}),
    ...(checkedRecovery ? { recovery: checkedRecovery } : {}),
    ...(checkedOutcome ? { outcome: checkedOutcome } : {}),
    at,
  };
}

// What the item's lastWrite becomes after `next`. (No effects is not "ok": it
// replaces a failure or a skip as any later outcome does.) A failure never replaces a
// success for the same version through the same connection: the write
// happened, and a duplicate that raced it (reported "uncertain" by the broker)
// says nothing new. Nor does a skip replace a success for the same version.
// Any later outcome (a retry, a new version) replaces a failure or a skip.
export function applyLastWrite(prev: LastWrite | null | undefined, next: LastWrite): LastWrite {
  if (next.status !== "ok" && prev?.status === "ok" && prev.taskId === next.taskId &&
      (next.status === "skipped" || prev.connectionId === next.connectionId)) {
    return prev;
  }
  return next;
}

// Stores the outcome on the item, by applyLastWrite's rules.
export async function recordLastWrite({ auth, itemId, taskId, connectionId, message, status, idempotencyKey, reason, recovery, outcome }: {
  auth: AuthArg;
  itemId: string;
  taskId: string;
  connectionId: string | null;
  message: string | null;
  status?: "skipped" | "none";
  idempotencyKey?: string;
  reason?: string;
  recovery?: Recovery;
  outcome?: CommandOutcome;
}): Promise<LastWrite> {
  const lastWrite = buildLastWrite({ taskId, connectionId, message, status, idempotencyKey, reason, recovery, outcome });
  if (lastWrite.status === "failed") {
    console.error("writeThroughCurrentConnection(): write failed for item", itemId, message);
  }
  const itemRef = db().doc(`users/${auth.uid}/items/${itemId}`);
  try {
    // A targeted write, not updateItem: recording the outcome is not a content change.
    return await db().runTransaction(async tx => {
      const prev = (await tx.get(itemRef)).data()?.lastWrite;
      const stored = applyLastWrite(prev, lastWrite);
      if (stored !== prev) tx.update(itemRef, { lastWrite: stored });
      return stored;
    });
  } catch (err) {
    console.error("writeThroughCurrentConnection(): failed to record the outcome for item", itemId, err);
    return lastWrite;
  }
}

// A publication keeps the connection it was made through. Items published
// before that was recorded were published through their (legacy, per-item)
// connectionId.
export const publicationConnectionOf = (data: any): string | null =>
  data?.publicationId ? (data.publicationConnectionId ?? data.connectionId ?? null) : null;

// Connection fields every Item shape carries. `connectionId` is the CURRENT
// connection for the item's language — what saves write through and what the
// preview shows — not anything stored on the item.
export async function itemConnectionFields(auth: AuthArg, data: any) {
  const lastWrite = data?.lastWrite;
  return {
    connectionId: isConnectableLang(data?.lang) ? await currentConnectionId({ auth, lang: data.lang }) : null,
    publicationConnectionId: publicationConnectionOf(data),
    lastWrite: itemWriteFields(lastWrite),
  };
}

// Repeats the write of the item's current version through the current
// connection — after a failed save write, or to write it through a connection
// chosen since. Same key derivation as the save, so a retry after a lost
// response never repeats the write.
export async function retryItemWrite({ auth, id }: { auth: AuthArg; id: string }) {
  requireFullAccount(auth, "connections");
  const itemDoc = await db().doc(`users/${auth.uid}/items/${id}`).get();
  if (!itemDoc.exists) {
    throw new Error("Item not found");
  }
  const itemData = itemDoc.data();
  if (!itemData.taskId) {
    throw new Error("This item has no saved version to write yet.");
  }
  if (!isConnectableLang(itemData.lang)) {
    throw new Error("This item's language does not use connections.");
  }
  const lastWrite = await writeThroughCurrentConnection({ auth, itemId: id, lang: itemData.lang, taskId: itemData.taskId });
  if (!lastWrite) {
    throw new Error("There is no current connection to write through. Choose one in Settings.");
  }
  return getItem({ auth, id });
}

// Checks an uncertain or partial save against the item bank (capability W5,
// WRITE-02), by the idempotency key that exact attempt used. A confirmed save
// becomes a success; anything else records what the check found, and the
// failure stands. Nothing is written to the item bank.
export async function reconcileItemWrite({ auth, id }: { auth: AuthArg; id: string }) {
  requireFullAccount(auth, "connections");
  const itemRef = db().doc(`users/${auth.uid}/items/${id}`);
  const itemDoc = await itemRef.get();
  if (!itemDoc.exists) {
    throw new Error("Item not found");
  }
  const write = itemDoc.data()?.lastWrite as LastWrite | undefined;
  const target = reconcileTarget(write);
  if (!target) {
    throw new Error("This save can't be checked: only an uncertain or partial save made since checks began can be.");
  }
  const summary = describeReconcile(await reconcileSave(auth.token, target));
  await db().runTransaction(async tx => {
    const now = (await tx.get(itemRef)).data()?.lastWrite as LastWrite | undefined;
    // A newer save since the check started: it decides, not this check.
    if (!now || now.idempotencyKey !== target.idempotencyKey || now.taskId !== write.taskId) return;
    const reconcile = { verdict: summary.verdict, text: summary.text, at: Date.now() };
    // A confirmed save is a success: its failure's message, reason, recovery
    // (error handling 3a) and outcome (4b) go with the failure.
    const { message: _failure, reason: _reason, recovery: _recovery, outcome: _outcome, ...rest } = now;
    tx.update(itemRef, {
      lastWrite: summary.verdict === "applied"
        ? { ...rest, status: "ok", confirmed: true, reconcile }
        : { ...now, reconcile },
    });
  });
  return getItem({ auth, id });
}

// Compiles an item's current version again instead of using the cached
// result, for any language. An item that writes through a connection runs
// through it again with a fresh idempotency key, so its protected calls (item-bank
// saves included) repeat. Each item-bank save writes new draft records under
// references of its own (registry v8, AT-10 B1), so a recompile adds new drafts
// and never changes earlier ones, or anything published from them.
// Anything else recompiles with the api's refresh. Either way the stored result
// is replaced, and the caller reloads the preview.
export async function recompileItem({ auth, id }: { auth: AuthArg; id: string }) {
  requireFullAccount(auth, "connections");
  await assertCanAuthor(auth, "recompile");
  const itemDoc = await db().doc(`users/${auth.uid}/items/${id}`).get();
  if (!itemDoc.exists) {
    throw new Error("Item not found");
  }
  const itemData = itemDoc.data();
  if (!itemData.taskId) {
    throw new Error("This item has no saved version to recompile yet.");
  }
  const lastWrite = await writeThroughCurrentConnection({
    auth, itemId: id, lang: itemData.lang, taskId: itemData.taskId, fresh: true,
  });
  if (lastWrite?.status === "failed") {
    throw new Error(`Recompile through the connection failed: ${lastWrite.message ?? "unknown error"}`);
  }
  if (!lastWrite) {
    const resp = await recompileTask({ authToken: auth.token, id: itemData.taskId });
    const errors = [
      ...(Array.isArray(resp?.data?.errors) ? resp.data.errors : []),
      ...(Array.isArray(resp?.errors) ? resp.errors : []),
    ];
    if (resp?.status !== "success" && errors.length === 0) {
      errors.push(resp?.error ?? `recompile ${resp?.status ?? "failed"}`);
    }
    if (errors.length) {
      throw new Error(`Recompile failed: ${errorMessages(errors).slice(0, LAST_WRITE_MESSAGE_LIMIT)}`);
    }
  }
  return getItem({ auth, id });
}

// Moves a published item's publication to its current version, through the
// CURRENT connection. The new publication is created first (the gateway
// requires a stored result for that version through that connection, which
// the save wrote), then the old one is deleted, so the item is never
// unpublished in between.
export async function republishItem({ auth, id }: { auth: AuthArg; id: string }) {
  requireFullAccount(auth, "connections");
  const itemRef = db().doc(`users/${auth.uid}/items/${id}`);
  const itemDoc = await itemRef.get();
  if (!itemDoc.exists) {
    throw new Error("Item not found");
  }
  const itemData = itemDoc.data();
  if (!itemData.publicationId) {
    throw new Error("This item is not published through a connection.");
  }
  const connectionId = (await resolveCurrentConnection({ auth, lang: itemData.lang }))?.connectionId ?? null;
  if (!connectionId) {
    throw new Error("There is no current connection to republish through. Choose one in Settings.");
  }
  if (itemData.publishedTaskId === itemData.taskId && publicationConnectionOf(itemData) === connectionId) {
    return getItem({ auth, id });
  }
  // Ensure the version has a stored result through this connection; a no-op
  // when its save already wrote (same idempotency key).
  await writeThroughCurrentConnection({ auth, itemId: id, lang: itemData.lang, taskId: itemData.taskId });
  let publicationId;
  try {
    publicationId = await createPublication({
      authToken: auth.token, taskId: itemData.taskId, connectionId,
    });
  } catch (err) {
    if (err instanceof PublicationError && err.status === 409) {
      throw new Error("The current version has not been written through the current connection. Retry the write, then republish.");
    }
    if (err instanceof PublicationError) {
      throw new Error(`Cannot republish this item: ${err.message}`);
    }
    throw err;
  }
  try {
    await deletePublication({ authToken: auth.token, publicationId: itemData.publicationId });
  } catch (err) {
    if (!(err instanceof PublicationError && err.status === 403 && /publication-not-found/.test(err.message))) {
      // The new publication stands either way; the old one is withdrawn later.
      console.error("republishItem(): failed to delete the previous publication", id, err);
    }
  }
  await itemRef.update({ publicationId, publishedTaskId: itemData.taskId, publicationConnectionId: connectionId });
  return getItem({ auth, id });
}
