// Fresh copies of a survey response for Copy and Share (docs/respondent-sessions-proposal.md
// §4.1): a new respondent gets a NEW item with its own session, reconstructed from the canonical
// program's validated survey form, never a copy of the folded program and never its answers.
// Wired (items.ts): with RESPONDENT_SESSIONS on, the console's Copy (createItem with its source
// item) and Share (shareItem) of a survey response come here; with it off they copy as before.
//
// - Evidence: the source item's CANONICAL task (the api's head of item.taskId), never its cached
//   `code`. Unreadable: refused, nothing created (`respondent-session-program-unavailable`).
// - Applicability: the task's language must be respondent-bound and declare
//   `respondent.freshCopy: "single-survey"` (only L0182); a label that disagrees with the task
//   is refused (`respondent-session-language-mismatch`), as the foundation refuses writes to it;
//   any other language is `respondent-copy-not-applicable` (copied as before, elsewhere).
// - The supported form (respondent-session.ts surveyForm): the program's value is exactly one
//   `survey` whose argument is a literal list of one `id "<string>"`, at most one
//   `session-id "<string>"` and any `response [...]` over literal values; nothing computed. Anything
//   else is refused, naming the reason (`respondent-copy-unsupported`), with nothing created.
// - The reconstruction: `survey [id "<id exactly as written>" session-id get-val-public "itemId"]..`
//   parsed with `itemId` = the new item's id, which is also its session. A named version
//   (`civic-priorities-7`) stays named byte for byte and a bare id stays bare; no response is
//   carried. The result is checked to be exactly that survey with exactly that session.
// - The new item: a new task (for Copy, posted under the caller; for Share, posted under the
//   recipient on their first read, as a share is today), `help` empty, no spec, no version
//   history, no transcript or cached recipe, `respondentSession` its own id. The source is only
//   read, never written.
// - Copy keeps ordinary Copy's allowance and accounting: the caller's creation gate
//   (assertItemCreateAllowed) runs before anything is posted or created, and the new item is
//   counted once (recordBillableItem), as createItem counts a copied item.
// - Share goes only to a full account: never to a system account (the shared trial or eval
//   account), whose items need a workspace this path can't name. The recipient's item and the
//   sender's share record are committed in one transaction, and the record is written by field
//   path, never read through an inherited property.

import admin from "firebase-admin";
import { db } from "./db.js";
import { NotFoundError, requireFullAccount } from "./errors.js";
import { findLanguageById } from "./lib/languages.js";
import { parseCode, postTask } from "./lib/task-api.js";
import { assertCanAuthor, assertItemCreateAllowed, isItemVisibleToFreePlan } from "./access.js";
import { recordBillableItem } from "./billing.js";
import { newItemDoc } from "./items.js";
import { isRenderableCopy, readMarksFence, newUnmarkedFields, markedCopyMark } from "./marks.js";
import {
  RESPONDENT_SESSION_FIELD, RespondentSessionRefused, isRespondentBound, refusal, respondentSessionsEnabled, surveyForm, taskHead,
} from "./respondent-session.js";
import type { AuthArg } from "./types.js";

const bare = (lang: unknown) => String(lang ?? "").replace(/^L/i, "").padStart(4, "0");
// A survey id that can be written back verbatim as a string literal.
const WRITABLE_ID = /^[^"\\`$\u0000-\u001f\u007f]+$/;

const unsupported = (detail: string) => {
  const base = refusal("respondent-copy-unsupported");
  return new RespondentSessionRefused("respondent-copy-unsupported", `${base.message} (${detail})`);
};

export const freshCopySource = (surveyId: string) => `survey [id "${surveyId}" session-id get-val-public "itemId"]..`;

// The new program for a fresh copy of `taskId` whose item is labelled `label`, carrying the new
// item's session. Throws RespondentSessionRefused, having created nothing.
export async function reconstructFreshCopy({ auth, taskId, label, newItemId }: {
  auth: AuthArg;
  taskId: unknown;
  label: unknown;
  newItemId: string;
}): Promise<{ lang: string; code: any; surveyId: string }> {
  if (typeof taskId !== "string" || !taskId) throw unsupported("it has no program");
  let head;
  try {
    head = await taskHead(taskId, auth);
  } catch {
    throw refusal("respondent-session-program-unavailable");
  }
  if (!isRespondentBound(head.lang)) {
    throw refusal(isRespondentBound(label) ? "respondent-session-language-mismatch" : "respondent-copy-not-applicable");
  }
  if (!isRespondentBound(label)) throw refusal("respondent-session-language-mismatch");
  const lang = bare(head.lang);
  if (findLanguageById(lang)?.respondent?.freshCopy !== "single-survey") throw refusal("respondent-copy-not-applicable");
  const form = surveyForm(head.code);
  if (!form) throw unsupported("it isn't exactly one survey with a literal id, session and response");
  if (form.sessions.length > 1) throw unsupported("it carries more than one session-id");
  if (!WRITABLE_ID.test(form.id)) throw unsupported("its survey id can't be written back exactly");
  const parsed = await parseCode({ lang, src: freshCopySource(form.id), publicValues: { itemId: newItemId } });
  if (parsed.errors?.length || !parsed.code) throw refusal("respondent-session-program-unavailable");
  const code = typeof parsed.code === "string" ? JSON.parse(parsed.code) : parsed.code;
  const rebuilt = surveyForm(code);
  if (!rebuilt || rebuilt.id !== form.id || rebuilt.responses !== 0 || rebuilt.sessions.length !== 1 || rebuilt.sessions[0] !== newItemId) {
    throw unsupported("the reconstruction didn't reproduce the survey exactly");
  }
  return { lang: String(head.lang), code, surveyId: form.id };
}

// The caller's source item, as an ordinary by-id read sees it.
async function readSource(auth: AuthArg, itemId: string) {
  if (!respondentSessionsEnabled()) throw refusal("respondent-copy-not-applicable");
  const snap = await db().doc(`users/${auth.uid}/items/${itemId}`).get();
  const data = snap.data();
  if (!data || !isItemVisibleToFreePlan(data, auth, { byId: true })) throw new NotFoundError("Item not found");
  return data;
}

const freshItem = ({ owner, id, source, name, code, taskId, now }: {
  owner: AuthArg; id: string; source: any; name?: string; code: unknown; taskId: string | null; now: number;
}) => ({
  ...newItemDoc({
    auth: owner, id, lang: source.lang, name: name ?? source.name, mark: 1, help: "[]", isPublic: false,
    client: source.client ?? "console", upstreamLangs: Array.isArray(source.upstreamLangs) ? source.upstreamLangs : [], timestamp: now,
  }),
  taskId,
  code,
  [RESPONDENT_SESSION_FIELD]: id,
  copiedFrom: { item: source.id ?? null },
});

// Copy: a fresh copy in the caller's own items, gated and counted as ordinary Copy is.
export async function copyRespondentItem({ auth, itemId, name, expectedTaskId }: {
  auth: AuthArg; itemId: string; name?: string;
  // The task the Copy menu saw on the item (null: it saw none): the copy is refused if the item
  // has moved on since, or if the menu saw no task.
  expectedTaskId?: string | null;
}) {
  const source = await readSource(auth, itemId);
  if (expectedTaskId !== undefined) {
    if (expectedTaskId === null) throw unsupported(typeof source.taskId === "string" && source.taskId ? "the copy didn't say which version to copy" : "it has no program");
    if (source.taskId !== expectedTaskId) throw unsupported("the item changed since it was shown");
  }
  await assertItemCreateAllowed(auth, source.lang, "copy");
  const ref = db().collection(`users/${auth.uid}/items`).doc();
  const { lang, code } = await reconstructFreshCopy({ auth, taskId: source.taskId, label: source.lang, newItemId: ref.id });
  let posted;
  try {
    posted = await postTask({ auth, task: { lang, code }, ephemeral: false, isPublic: false });
  } catch {
    throw refusal("respondent-session-program-unavailable");
  }
  if (!posted?.id) throw refusal("respondent-session-program-unavailable");
  const item: Record<string, any> = freshItem({ owner: auth, id: ref.id, source: { ...source, id: itemId }, name, code, taskId: posted.id, now: Date.now() });
  await ref.create(item);
  await recordBillableItem({ auth, itemId: ref.id, taskId: posted.id, lang: source.lang, client: item.client });
  return { id: ref.id, taskId: posted.id as string };
}

// The accounts no person signs in as (writes.ts): the shared trial account and the eval account.
const systemUids = () => [process.env.FREE_PLAN_UID, process.env.EVAL_UID].filter((u): u is string => Boolean(u));

// Share: a fresh copy in the recipient's items (its task is posted under the recipient when they
// first read it, as a shared item's is). The recipient's item and the sender's share record are
// committed together.
export async function shareRespondentItem({ auth, itemId, targetUserId }: { auth: AuthArg; itemId: string; targetUserId: string }) {
  requireFullAccount(auth, "sharing");
  await assertCanAuthor(auth, "share");
  const source = await readSource(auth, itemId);
  if (typeof targetUserId !== "string" || !targetUserId || systemUids().includes(targetUserId)) {
    throw new NotFoundError("Target user not found");
  }
  const targetRef = db().doc(`users/${targetUserId}`);
  if (!(await targetRef.get()).exists) throw new NotFoundError("Target user not found");
  const ref = db().collection(`users/${targetUserId}/items`).doc();
  const { code } = await reconstructFreshCopy({ auth, taskId: source.taskId, label: source.lang, newItemId: ref.id });
  const now = Date.now();
  // The recipient hasn't seen it: unmarked, when it has a program to re-post (marks.ts
  // isRenderableCopy), whatever the source's client tag or mark says.
  const base: Record<string, any> = {
    ...freshItem({ owner: { uid: targetUserId } as AuthArg, id: ref.id, source: { ...source, id: itemId }, code, taskId: null, now }),
    sharedFrom: auth.uid,
  };
  for (const field of ["unmarkSeq", "unmarkSource", "unviewed", "lastClientSave"]) delete base[field];
  base.mark = markedCopyMark(base.mark);
  await db().runTransaction(async (tx) => {
    if (!(await tx.get(targetRef)).exists) throw new NotFoundError("Target user not found");
    const fenceOn = await readMarksFence(tx);
    const item = isRenderableCopy({ code }) ? { ...base, ...newUnmarkedFields(fenceOn, base.mark) } : base;
    tx.create(ref, item);
    // By field path: the item and recipient ids are keys, never looked up on an object.
    tx.set(db().doc(`users/${auth.uid}`), {
      sharedItems: { [itemId]: { sharedWith: admin.firestore.FieldValue.arrayUnion(targetUserId), sharedAt: { [targetUserId]: now } } },
    }, { merge: true });
  });
  return { id: ref.id };
}
