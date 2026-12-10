// Operator actions for the marked/unmarked rollout (marks.ts): the writer fence, the
// backfill from the legacy `unviewed` flag, its revert, and the final field drop.
// Every item write is its own transaction that re-reads the item, so none of them
// can undo a concurrent view, Unmark or mark change.
import admin from "firebase-admin";
import { db } from "./db.js";
import {
  GREEN_MARK, HIDDEN_MARK, MARKS_FENCE_PATH, UNMARKED_MARK, UNVIEWED_FIELD, isUnmarked, readMarksFence, unmarkSeqOf,
} from "./marks.js";

export async function setMarksFence({ on, by }: { on: boolean; by: string }) {
  await db().doc(MARKS_FENCE_PATH).set({ unmarkedWrites: on, changedAt: Date.now(), changedBy: by }, { merge: true });
}

export async function marksFenceStatus(): Promise<boolean> {
  return db().runTransaction(tx => readMarksFence(tx));
}

// Only users/{uid}/items, not another collection that happens to be called "items".
const isUserItem = (ref: FirebaseFirestore.DocumentReference) => ref.parent.parent?.parent?.id === "users";

export type PassResult = { scanned: number; changed: number; skipped: number; fenceOff: number };

async function eachItem(
  query: FirebaseFirestore.Query,
  apply: boolean,
  decide: (fresh: any) => Record<string, unknown> | null,
  { needsFence = false }: { needsFence?: boolean } = {},
): Promise<PassResult> {
  const snap = await query.get();
  const result: PassResult = { scanned: 0, changed: 0, skipped: 0, fenceOff: 0 };
  for (const doc of snap.docs) {
    if (!isUserItem(doc.ref)) continue;
    result.scanned += 1;
    if (!apply) {
      if (decide(doc.data())) result.changed += 1;
      else result.skipped += 1;
      continue;
    }
    const outcome = await db().runTransaction(async (tx) => {
      const fresh = (await tx.get(doc.ref)).data();
      if (needsFence && !(await readMarksFence(tx))) return "fence-off";
      const writes = fresh ? decide(fresh) : null;
      if (!writes) return "skipped";
      tx.update(doc.ref, writes);
      return "changed";
    });
    if (outcome === "changed") result.changed += 1;
    else if (outcome === "fence-off") result.fenceOff += 1;
    else result.skipped += 1;
  }
  return result;
}

// Items still flagged `unviewed` become unmarked (mark 6), unless hidden. Refused per
// item while the fence is off.
export const backfillUnmarked = ({ apply }: { apply: boolean }) =>
  eachItem(db().collectionGroup("items").where(UNVIEWED_FIELD, "==", true), apply, (fresh) => {
    if (fresh[UNVIEWED_FIELD] !== true) return null;
    const mark = Number(fresh.mark);
    if (mark === HIDDEN_MARK || mark === UNMARKED_MARK) return null;
    return { mark: UNMARKED_MARK, unmarkSeq: unmarkSeqOf(fresh) + 1, unmarkSource: "external" };
  }, { needsFence: true });

// Rollback: unmarked items go back to green with the legacy flag, which the shipped
// console reads. Run with the fence off.
export const revertUnmarked = ({ apply }: { apply: boolean }) =>
  eachItem(db().collectionGroup("items").where("mark", "==", UNMARKED_MARK), apply, (fresh) =>
    isUnmarked(fresh) ? { mark: GREEN_MARK, [UNVIEWED_FIELD]: true } : null);

export async function countUnmarked(): Promise<number> {
  const snap = await db().collectionGroup("items").where("mark", "==", UNMARKED_MARK).get();
  return snap.docs.filter(d => isUserItem(d.ref)).length;
}

// Release B: the legacy flag goes, only where the mark agrees with it.
export const dropUnviewedField = ({ apply }: { apply: boolean }) =>
  eachItem(db().collectionGroup("items").where(UNVIEWED_FIELD, "in", [true, false]), apply, (fresh) => {
    if (!(UNVIEWED_FIELD in fresh)) return null;
    if ((fresh[UNVIEWED_FIELD] === true) !== isUnmarked(fresh)) return null;
    return { [UNVIEWED_FIELD]: admin.firestore.FieldValue.delete() };
  });
