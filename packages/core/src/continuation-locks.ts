// The console's continuation records and item locks: the console half of protocol (c)
// (graffiticode repo: docs/c4-continuation-race-review.md §5, docs/c4-runtime-lifecycle.md §6,
// §7 and §9). The transitions themselves are in continuation-console.ts; this module holds what
// every item write path needs to respect them.
//
// An item taking part in a continuation carries `continuation = { state, opId, namespace }`:
//   continuing   the source X, from C1 until C3 (or until the cancellation cleanup)
//   read-only    the source X, from C3. Terminal once the operation completes: authority has
//                moved to the destination. Reverted to open only by the cancellation cleanup.
//   pending      the destination T, from C1 until C3
//   finalizing   T, from C3 until C5 unlock (which removes the field: T is then active)
//   cancelled    T, after the cancellation cleanup: never usable
// No state accepts answers, regenerations or edits. A read-only source may be archived (or
// un-archived) once its operation completed, since archive is visibility only (lifecycle §6);
// nothing else is allowed on a locked item. The field is written only by continuation-console.ts.
//
// Console operation records live in `<ns>continuation-ops/<sha256(opId)>`, where <ns> is "" for
// the production namespace and "canary-" for the canary one, the namespace C0 returned (the
// console never decides it).

import { createHash } from "node:crypto";
import admin from "firebase-admin";
import { db } from "./db.js";
import { refusal } from "./respondent-session.js";

export const CONTINUATION_FIELD = "continuation";
// The item's content revision: incremented by every write of its program (taskId or code), so
// it changes whenever the program does, whatever the clock says. A continuation registers the
// source at this revision and C1 checks it. Absent on an item never revised since: 0.
export const CONTENT_REVISION_FIELD = "contentRevision";
export const nextContentRevision = () => ({ [CONTENT_REVISION_FIELD]: admin.firestore.FieldValue.increment(1) });
export const NAMESPACES = ["production", "canary"] as const;
export type Namespace = (typeof NAMESPACES)[number];
export const ITEM_LOCK_STATES = ["continuing", "read-only", "pending", "finalizing", "cancelled"] as const;
export type ItemLockState = (typeof ITEM_LOCK_STATES)[number];
export type ItemLock = { state: ItemLockState; opId: string; namespace: Namespace };


export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

// Canonical JSON (sorted keys, undefined fields left out), as the api's digests use.
export const canonicalJson = (value: unknown): string =>
  value === null || typeof value !== "object"
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? `[${value.map(canonicalJson).join(",")}]`
      : `{${Object.keys(value as object).filter(k => (value as any)[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson((value as any)[k])}`).join(",")}}`;

export const isNamespace = (value: unknown): value is Namespace => NAMESPACES.includes(value as Namespace);

const prefixOf = (namespace: Namespace) => (namespace === "canary" ? "canary-" : "");

// The console operation's document, in the namespace C0 recorded.
export const consoleOpRef = (namespace: Namespace, opId: string) => {
  if (!isNamespace(namespace)) throw new Error(`unknown continuation namespace ${String(namespace)}`);
  return db().doc(`${prefixOf(namespace)}continuation-ops/${sha256(opId)}`);
};

// An item's continuation lock, or null for an item outside any continuation. A field that is
// present but malformed is a lock too (fail closed).
export const continuationOf = (item: any): ItemLock | null => {
  const lock = item?.[CONTINUATION_FIELD];
  if (lock === undefined || lock === null) return null;
  return lock;
};

const wellFormed = (lock: any): lock is ItemLock =>
  lock && typeof lock === "object" && ITEM_LOCK_STATES.includes(lock.state) && typeof lock.opId === "string" && isNamespace(lock.namespace);

// The destination states ordinary reads don't show: a destination is hidden until C5 unlocks
// it (pending, finalizing), and for good once cancelled. Sources (continuing, read-only) stay
// visible under the ordinary rules. Visibility follows the stored state whatever
// RESPONDENT_SESSIONS says, and is console visibility only: authority isn't affected.
// Internal readers (the continuation steps, recovery, status) read the documents directly.
export const HIDDEN_DESTINATION_STATES = ["pending", "finalizing", "cancelled"] as const;
export const HIDDEN_STATE_PATH = `${CONTINUATION_FIELD}.state`;
export const isHiddenDestination = (item: any) =>
  (HIDDEN_DESTINATION_STATES as readonly string[]).includes(continuationOf(item)?.state as string);

// Content writes (answers, regenerations, program edits) and every metadata change on a
// locked item are refused, with the item unchanged.
export function assertNotContinuing(item: any) {
  if (continuationOf(item)) throw refusal("respondent-session-continuing");
}

// A metadata-only update (`updates` holds no program change). Allowed on an unlocked item;
// on a locked one only an archive-state change (`mark` alone) of a read-only source whose
// operation completed. `readOp` reads the console operation (a transaction's or a plain get).
export async function assertMetadataWriteAllowed(item: any, updates: Record<string, unknown>, readOp: (ref: FirebaseFirestore.DocumentReference) => Promise<any>) {
  const lock = continuationOf(item);
  if (!lock) return;
  const keys = Object.keys(updates);
  if (wellFormed(lock) && lock.state === "read-only" && keys.length === 1 && keys[0] === "mark") {
    const op = await readOp(consoleOpRef(lock.namespace, lock.opId));
    if (op?.state === "completed" && op?.opId === lock.opId) return;
  }
  throw refusal("respondent-session-continuing");
}
