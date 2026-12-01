// The respondent-session foundation (docs/respondent-sessions-proposal.md §4.2; the
// graffiticode repo's C4: docs/c4-l0182-assignment-plan.md, docs/c4-runtime-lifecycle.md).
//
// A respondent-bound language (the catalog's `respondent`, only L0182) folds a session into
// its programs: `session-id get-val-public "itemId"`. Today every parse folds the item's own
// id, so a program that carries another item's session would silently become another
// respondent at its next regeneration. Under RESPONDENT_SESSIONS=on, the session is
// server-owned instead:
//
// - Each respondent-bound item gets `respondentSession`, written only here, never by a
//   client, an agent tool or a program. A new item's is its own id.
// - Whether a write is respondent-bound is decided by the CANONICAL task: the language of the
//   head of the program being written, as the api holds it, never the item's label alone. A
//   label and a task that disagree about it are refused.
// - An item without a session gets one only when it is DEMONSTRATED: no program yet, or its
//   canonical task (the api's copy of item.taskId, never the item's cached `code`) is one
//   supported survey whose one `session-id` is the literal item id. That evidence names the
//   task it was read from, and the commit checks the item still holds that task. Anything
//   else (a historical copy carrying another session, a sessionless program, an unsupported
//   or computed one, evidence that couldn't be read) is refused: the revision isn't made and
//   nothing is stored, while reads and the stored program stay as they are.
// - Every generation, MCP create/update and editor parse folds that session as
//   `publicValues.itemId`.
// - Every program committed for such an item must be one supported survey carrying the
//   session exactly once. The commit re-reads the item in its transaction and decides again
//   (commitGuard), so a concurrent change can't slip a different session past an earlier check.
//
// The supported survey (proposal §4.1, the form the slice 0 inventory found in every working
// program): the program's value is exactly one `survey` whose argument is a literal list of
// `id "<string>"`, `session-id "<string>"` and `response [...]`, the response holding only its
// own words over literal values. Nothing computed may sit anywhere in it, since the compiler
// may take a session from a computation (`get 1 [session-id "a" {sessionId: "b"}]` names b).
//
// Off (the default), nothing here changes behaviour, except that copies never carry
// `respondentSession`. On, Copy and Share are fresh responses (a new respondent), and a claim
// keeps a demonstrated session (claims.ts claimPlan; docs/respondent-sessions-transition.md).

import { findLanguageById } from "./lib/languages.js";
import { getApiTask } from "./lib/api.js";
import { ConflictError } from "./errors.js";
import { db } from "./db.js";
import { isItemVisibleToFreePlan } from "./access.js";

export const RESPONDENT_SESSION_FIELD = "respondentSession";

export const respondentSessionsEnabled = (env: Record<string, string | undefined> = process.env) =>
  env.RESPONDENT_SESSIONS === "on";

const bare = (lang: unknown) => String(lang ?? "").replace(/^L/i, "").padStart(4, "0");

export const isRespondentBound = (lang: unknown) =>
  lang !== undefined && lang !== null && lang !== "" && findLanguageById(bare(lang))?.respondent?.binding === "itemId";

// Both, the flag and the language.
export const governs = (lang: unknown, env?: Record<string, string | undefined>) =>
  respondentSessionsEnabled(env) && isRespondentBound(lang);

export class RespondentSessionRefused extends ConflictError {
  constructor(reason: string, message: string) {
    super(reason, message);
    this.name = "RespondentSessionRefused";
  }
}

const MESSAGES: Record<string, string> = {
  "respondent-session-historical-copy":
    "This survey response carries another item's session, so it can't be revised here; it is unchanged. To answer again, start a new response.",
  "respondent-session-sessionless":
    "This survey response has no session, so it can't be revised without changing which version it answers. It is unchanged.",
  "respondent-session-unresolved":
    "This survey response's session can't be determined from its program, so it can't be revised. It is unchanged.",
  "respondent-session-unverified":
    "This survey response's stored program couldn't be checked against its task, so it can't be revised now. It is unchanged; try again.",
  "respondent-session-mismatch":
    "The program must be one survey carrying this response's session exactly once, as `session-id get-val-public \"itemId\"`, with nothing computed. Nothing was saved.",
  "respondent-session-program-unavailable":
    "The program couldn't be read back to check it. Nothing was saved; try again.",
  "respondent-session-language-mismatch":
    "This item's language and its program's disagree about whether it is a survey response. Nothing was saved.",
  "respondent-session-copy-unsupported":
    "A survey response is copied as a fresh response made from its item, and this copy didn't name the item. Nothing was copied.",
  "respondent-session-changed":
    "This survey response changed while the revision was prepared. Read it again, then retry.",
  "respondent-copy-unsupported":
    "This survey response's program isn't one survey in the supported form, so a fresh copy can't be made from it. Nothing was copied.",
  "respondent-copy-not-applicable":
    "Fresh copies are only for survey responses; this item is copied as before. Nothing was copied here.",
  "respondent-session-continuing":
    "This survey response is being continued under another owner, or already was, so it can't be changed here. Nothing was saved.",
};

export const refusal = (reason: string) => new RespondentSessionRefused(reason, MESSAGES[reason] ?? reason);

// ---------------------------------------------------------------------------
// The folded program: the parser's node pool, { "<nid>": { tag, elts }, root }.

type Pool = Record<string, any>;

export const poolOf = (code: unknown): Pool | null => {
  if (code === null || code === undefined) return null;
  if (typeof code === "string") {
    try {
      return poolOf(JSON.parse(code));
    } catch {
      return null;
    }
  }
  return typeof code === "object" && !Array.isArray(code) ? (code as Pool) : null;
};

const LITERALS = new Set(["STR", "NUM", "BOOL", "NULL"]);
// A response's own words; each takes literal values (lists, strings, numbers) or more of them
// (a ratings entry is a list of item/rating/comment).
const RESPONSE_WORDS = new Set(["CHOICES", "WRITE_IN", "RATINGS", "ITEM", "RATING", "COMMENT"]);
const DEPTH_LIMIT = 64;

// The sessions of a supported survey program: the literal `session-id` values in its one
// survey's attribute list, in order. null for anything else, which a session can't be read
// from (several surveys, a computed or non-literal argument anywhere, an unknown word).
export const surveySessions = (code: unknown): string[] | null => surveyForm(code)?.sessions ?? null;

// The supported survey's parts (proposal §4.1): its one `id` literal, its `session-id` literals
// in order, and whether it holds a response. null for anything else.
export type SurveyForm = { id: string; sessions: string[]; responses: number };
export const surveyForm = (code: unknown): SurveyForm | null => {
  const pool = poolOf(code);
  if (!pool || !Object.hasOwn(pool, "root")) return null;
  const node = (id: unknown): any => {
    if (typeof id !== "number") return undefined;
    const key = String(id);
    const n = Object.hasOwn(pool, key) ? pool[key] : undefined;
    return n && typeof n === "object" && typeof n.tag === "string" && Array.isArray(n.elts) ? n : undefined;
  };
  const str = (n: any): string | null => (n?.tag === "STR" && typeof n.elts[0] === "string" ? n.elts[0] : null);
  // A response value: a literal, a list of values, or a response word over one value, at most
  // DEPTH_LIMIT deep. The pool is a graph: the parser shares equal nodes, and a request can
  // share or cycle them on purpose. So each node is judged once, by its height (the longest
  // path below it, 0 for a literal, -1 for an invalid value), and a node reached again while
  // it is still being judged is a cycle, so invalid. The work is linear in the pool's edges,
  // and the recursion is never deeper than the limit.
  const heights = new Map<string, number>();
  const judging = new Set<string>();
  const height = (id: unknown, depth: number): number => {
    const n = node(id);
    if (!n || depth > DEPTH_LIMIT) return -1;
    const key = String(id);
    const known = heights.get(key);
    if (known !== undefined) return known;
    if (judging.has(key)) return -1;
    judging.add(key);
    let h = -1;
    if (LITERALS.has(n.tag)) {
      h = 0;
    } else if (n.tag === "LIST" || (RESPONSE_WORDS.has(n.tag) && n.elts.length === 1)) {
      h = 0;
      for (const e of n.elts) {
        const c = height(e, depth + 1);
        if (c < 0) { h = -1; break; }
        h = Math.max(h, c + 1);
      }
    }
    judging.delete(key);
    // A failure from the depth bound below this node depends on where it was reached, not on
    // the node; it fails the whole value anyway, so it isn't remembered as the node's own.
    if (h >= 0) heights.set(key, h);
    return h;
  };
  const responseValue = (id: unknown): boolean => {
    const h = height(id, 0);
    return h >= 0 && h <= DEPTH_LIMIT;
  };
  const prog = node(pool.root);
  if (prog?.tag !== "PROG" || prog.elts.length !== 1) return null;
  const exprs = node(prog.elts[0]);
  if (exprs?.tag !== "EXPRS" || exprs.elts.length !== 1) return null;
  const survey = node(exprs.elts[0]);
  if (survey?.tag !== "SURVEY" || survey.elts.length !== 1) return null;
  const attrs = node(survey.elts[0]);
  if (attrs?.tag !== "LIST") return null;
  const sessions: string[] = [];
  const ids: string[] = [];
  let responses = 0;
  for (const e of attrs.elts) {
    const a = node(e);
    if (!a || a.elts.length !== 1) return null;
    const arg = node(a.elts[0]);
    if (a.tag === "ID") {
      const id = str(arg);
      if (id === null) return null;
      ids.push(id);
    } else if (a.tag === "SESSION_ID") {
      const s = str(arg);
      if (s === null) return null;
      sessions.push(s);
    } else if (a.tag === "RESPONSE") {
      if (arg?.tag !== "LIST" || !responseValue(a.elts[0])) return null;
      responses += 1;
    } else {
      return null;
    }
  }
  return ids.length === 1 ? { id: ids[0], sessions, responses } : null;
};

// ---------------------------------------------------------------------------
// Evidence: an item's canonical task, as the api holds it.

export type TaskHead = { taskId: string; lang: string | null; code: unknown };

// The head segment of a task (a composition's `head+up…` reads one entry per segment). Throws
// when the api can't be read.
export const taskHead = async (taskId: string, auth: any): Promise<TaskHead> => {
  const task = await getApiTask({ id: taskId, auth });
  const head = Array.isArray(task) ? task[0] : task;
  if (!head || typeof head !== "object") throw new Error("task not found");
  return { taskId, lang: head.lang != null ? String(head.lang) : null, code: head.code ?? null };
};

export type ItemLike = { id?: string; lang?: string; code?: unknown; respondentSession?: unknown; taskId?: unknown } | null | undefined;
export type SessionPlan = { session: string; initialize: boolean };

const hasSession = (item: ItemLike) => item?.respondentSession !== undefined && item?.respondentSession !== null;
const isNew = (item: ItemLike) => !item || (!item.taskId && !hasSession(item) && (item.code === undefined || item.code === null));

// What demonstrating an item's session needs: its current task, read from the api. null when
// none is needed (no task, or a session already established) or when it couldn't be read (the
// plan then refuses: unavailable evidence never initializes a session).
export const gatherEvidence = async (item: ItemLike, auth: any): Promise<TaskHead | null> => {
  if (!item || hasSession(item) || typeof item.taskId !== "string" || !item.taskId) return null;
  try {
    return await taskHead(item.taskId, auth);
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// The decision: which session an item's next program must carry.

// For a respondent-bound item, as `item` reads now. `evidence` is its canonical task (see
// gatherEvidence), required whenever the item holds a task and no session yet. Throws
// RespondentSessionRefused when the session isn't demonstrated.
export const planSession = (item: ItemLike, itemId: string, evidence: TaskHead | null = null): SessionPlan => {
  if (hasSession(item)) {
    const established = item!.respondentSession;
    if (typeof established !== "string" || established.length === 0) throw refusal("respondent-session-unresolved");
    return { session: established, initialize: false };
  }
  if (isNew(item)) return { session: itemId, initialize: true };
  // A program with no canonical task (a cached copy) can't be checked.
  if (typeof item!.taskId !== "string" || !item!.taskId) throw refusal("respondent-session-unverified");
  if (!evidence || evidence.taskId !== item!.taskId) throw refusal("respondent-session-unverified");
  if (!isRespondentBound(evidence.lang)) throw refusal("respondent-session-language-mismatch");
  const sessions = surveySessions(evidence.code);
  if (sessions === null) throw refusal("respondent-session-unresolved");
  if (sessions.length === 0) throw refusal("respondent-session-sessionless");
  if (sessions.length !== 1) throw refusal("respondent-session-unresolved");
  if (sessions[0] !== itemId) throw refusal("respondent-session-historical-copy");
  return { session: itemId, initialize: true };
};

// A program for a respondent-bound item: one supported survey, carrying the session once.
export const assertProgramSession = (code: unknown, session: string) => {
  if (poolOf(code) === null) throw refusal("respondent-session-program-unavailable");
  const sessions = surveySessions(code);
  if (sessions === null || sessions.length !== 1 || sessions[0] !== session) throw refusal("respondent-session-mismatch");
};

// Whether a write of a program is respondent-bound, from the item's label and the canonical
// language of the program being written. They must agree, except on a new item, whose label
// follows its first program. With the flag on, a write whose program language is unknown is
// refused: it can't be shown not to be a survey response.
export const governedWrite = ({ item, label, canonical }: { item: ItemLike; label: unknown; canonical: unknown }): boolean => {
  if (!respondentSessionsEnabled()) return false;
  if (canonical === undefined || canonical === null || canonical === "") throw refusal("respondent-session-program-unavailable");
  const byLabel = isRespondentBound(label) || hasSession(item);
  const byTask = isRespondentBound(canonical);
  if (byLabel !== byTask && !isNew(item)) throw refusal("respondent-session-language-mismatch");
  return byTask;
};

// At commit, inside the write's transaction, with the item as that transaction read it.
// Decides the session again from that read and checks the program being written against it.
// `evidence` is the canonical task the plan was demonstrated from: the item must still hold
// that task. Returns the fields to add to the write: the session, when this write establishes
// it. Not respondent-bound: nothing to add.
export const commitGuard = ({ item, itemId, label, canonical, code, expected, evidence = null }: {
  item: ItemLike;
  itemId: string;
  label: unknown;
  canonical: unknown;
  code: unknown;
  expected?: string | null;
  evidence?: TaskHead | null;
}): Record<string, string> => {
  if (!governedWrite({ item, label, canonical })) return {};
  const plan = planSession(item, itemId, evidence);
  if (expected !== undefined && expected !== null && expected !== plan.session) throw refusal("respondent-session-changed");
  assertProgramSession(code, plan.session);
  return plan.initialize ? { [RESPONDENT_SESSION_FIELD]: plan.session } : {};
};

// A copy never carries the source's session: Copy and Share are a new respondent, and a claim
// sets a session only once it is demonstrated (claims.ts claimPlan).
export const withoutRespondentSession = <T extends Record<string, any>>(doc: T): T => {
  const copy = { ...doc };
  delete copy[RESPONDENT_SESSION_FIELD];
  return copy;
};

// A copy of a respondent-bound item's program as-is (Copy or Share without the fresh-copy path):
// refused, so none can bypass the session rules; the fresh copy (respondent-copy.ts) is the way.
// Decided from the label and the canonical task: a program that can't be read is refused too.
export const assertCopyAllowed = async ({ label, taskId, code, auth }: { label: unknown; taskId?: unknown; code?: unknown; auth: any }) => {
  if (!respondentSessionsEnabled()) return;
  if (isRespondentBound(label)) throw refusal("respondent-session-copy-unsupported");
  if (typeof taskId === "string" && taskId) {
    let head: TaskHead;
    try {
      head = await taskHead(taskId, auth);
    } catch {
      throw refusal("respondent-session-program-unavailable");
    }
    if (isRespondentBound(head.lang)) throw refusal("respondent-session-copy-unsupported");
    return;
  }
  // A program with no canonical task can't be shown not to be a survey response.
  if (code !== undefined && code !== null) throw refusal("respondent-session-unverified");
};

// The session a producer should fold for `itemId` (generation, the editor's parse), read from
// the caller's own item and its canonical task: null when nothing is governed (fold the item's
// id, as today), the session otherwise. Refused (RespondentSessionRefused) when it isn't
// demonstrated. An item the caller can't see, or one not created yet, is planned as new; the
// commit decides again.
export const respondentSessionForRequest = async ({ auth, itemId, lang }: {
  auth: { uid?: string; freePlan?: boolean; sessionNamespace?: string; token?: string } | null | undefined;
  itemId: unknown;
  lang: unknown;
}): Promise<string | null> => {
  if (!governs(lang) || typeof itemId !== "string" || !itemId) return null;
  let item: ItemLike = null;
  if (auth?.uid) {
    const data = (await db().doc(`users/${auth.uid}/items/${itemId}`).get()).data() ?? null;
    item = data && isItemVisibleToFreePlan(data, auth as any, { byId: true }) ? data : null;
  }
  return planSession(item, itemId, await gatherEvidence(item, auth)).session;
};
