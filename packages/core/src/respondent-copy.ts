// Fresh copies of a survey response for Copy and Share (docs/respondent-sessions-proposal.md
// §4.1): a new respondent gets a NEW item with its own session, reconstructed from the canonical
// program's validated survey form, never a copy of the folded program and never its answers.
// Not wired: the console's Copy and Share still refuse a respondent-bound item while
// RESPONDENT_SESSIONS is on (respondent-session.ts assertCopyAllowed), and copy as before when off.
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

import { db } from "./db.js";
import { NotFoundError, requireFullAccount } from "./errors.js";
import { findLanguageById } from "./lib/languages.js";
import { parseCode, postTask } from "./lib/task-api.js";
import { isItemVisibleToFreePlan } from "./access.js";
import { newItemDoc } from "./items.js";
import {
  RESPONDENT_SESSION_FIELD, RespondentSessionRefused, isRespondentBound, refusal, respondentSessionsEnabled, surveyForm, taskHead,
} from "./respondent-session.js";
import { isHiddenDestination } from "./continuation-locks.js";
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
  if (!data || isHiddenDestination(data) || !isItemVisibleToFreePlan(data, auth, { byId: true })) throw new NotFoundError("Item not found");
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

// Copy: a fresh copy in the caller's own items.
export async function copyRespondentItem({ auth, itemId, name }: { auth: AuthArg; itemId: string; name?: string }) {
  const source = await readSource(auth, itemId);
  const ref = db().collection(`users/${auth.uid}/items`).doc();
  const { lang, code } = await reconstructFreshCopy({ auth, taskId: source.taskId, label: source.lang, newItemId: ref.id });
  let posted;
  try {
    posted = await postTask({ auth, task: { lang, code }, ephemeral: false, isPublic: false });
  } catch {
    throw refusal("respondent-session-program-unavailable");
  }
  if (!posted?.id) throw refusal("respondent-session-program-unavailable");
  await ref.create(freshItem({ owner: auth, id: ref.id, source: { ...source, id: itemId }, name, code, taskId: posted.id, now: Date.now() }));
  return { id: ref.id, taskId: posted.id as string };
}

// Share: a fresh copy in the recipient's items (its task is posted under the recipient when they
// first read it, as a shared item's is). The sender's share record is kept as Share keeps it.
export async function shareRespondentItem({ auth, itemId, targetUserId }: { auth: AuthArg; itemId: string; targetUserId: string }) {
  requireFullAccount(auth, "sharing");
  const source = await readSource(auth, itemId);
  if (typeof targetUserId !== "string" || !targetUserId || !(await db().doc(`users/${targetUserId}`).get()).exists) {
    throw new NotFoundError("Target user not found");
  }
  const ref = db().collection(`users/${targetUserId}/items`).doc();
  const { code } = await reconstructFreshCopy({ auth, taskId: source.taskId, label: source.lang, newItemId: ref.id });
  const now = Date.now();
  await ref.create({ ...freshItem({ owner: { uid: targetUserId } as AuthArg, id: ref.id, source: { ...source, id: itemId }, code, taskId: null, now }), sharedFrom: auth.uid });
  const senderRef = db().doc(`users/${auth.uid}`);
  await db().runTransaction(async (tx) => {
    const shared = (await tx.get(senderRef)).data()?.sharedItems ?? {};
    const entry = shared[itemId] ?? { sharedWith: [], sharedAt: {} };
    if (!entry.sharedWith.includes(targetUserId)) entry.sharedWith.push(targetUserId);
    entry.sharedAt[targetUserId] = now;
    tx.set(senderRef, { sharedItems: { ...shared, [itemId]: entry } }, { merge: true });
  });
  return { id: ref.id };
}
