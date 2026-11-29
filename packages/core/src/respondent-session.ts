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
// - An item without one gets it only when its session is DEMONSTRATED: no program yet, or
//   exactly one survey whose one `session-id` is the literal item id. Anything else (a
//   historical copy carrying another session, a sessionless program, a computed or repeated
//   session) is refused: the revision isn't made and nothing is stored, while reads and the
//   stored program stay as they are. Resolving such an item (continuing its session through a
//   rebinding, or starting a new response) is separate work.
// - Every generation, MCP create/update and editor parse folds that session as
//   `publicValues.itemId`.
// - Every program committed for such an item is checked after parsing: exactly one
//   `session-id`, a string literal equal to the session. The commit re-reads the item in its
//   transaction and decides again (commitGuard), so a concurrent change can't slip a
//   different session past an earlier check.
//
// Off (the default), nothing here changes behaviour: sessionFor answers the item's own id and
// the guards accept everything, except that copies never carry `respondentSession` (it is the
// source's, and a copy is a new respondent).

import { findLanguageById } from "./lib/languages.js";
import { ConflictError } from "./errors.js";
import { db } from "./db.js";
import { isItemVisibleToFreePlan } from "./access.js";

export const RESPONDENT_SESSION_FIELD = "respondentSession";

export const respondentSessionsEnabled = (env: Record<string, string | undefined> = process.env) =>
  env.RESPONDENT_SESSIONS === "on";

const bare = (lang: unknown) => String(lang ?? "").replace(/^L/i, "").padStart(4, "0");

export const isRespondentBound = (lang: unknown) => findLanguageById(bare(lang))?.respondent?.binding === "itemId";

// Both, the flag and the language: the only case this module changes anything for.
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
    "This survey response carries another item's session, so it can't be revised here. It needs to be continued explicitly or started as a new response; it is unchanged.",
  "respondent-session-sessionless":
    "This survey response has no session, so it can't be revised without changing which version it answers. It is unchanged.",
  "respondent-session-unresolved":
    "This survey response's session can't be determined from its program, so it can't be revised. It is unchanged.",
  "respondent-session-mismatch":
    "The program must carry this response's session exactly once, as `session-id get-val-public \"itemId\"`. Nothing was saved.",
  "respondent-session-program-unavailable":
    "The program couldn't be read back to check its session. Nothing was saved; try again.",
  "respondent-session-copy-unsupported":
    "Survey responses can't be copied, shared or claimed yet: a copy is a new respondent and needs a fresh response. The original is unchanged.",
  "respondent-session-changed":
    "This survey response's session changed while the revision was prepared. Read it again, then retry.",
};

export const refusal = (reason: keyof typeof MESSAGES | string) =>
  new RespondentSessionRefused(reason, MESSAGES[reason] ?? reason);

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

// What a program says about its sessions, from the nodes reachable from its root.
// `sessions`: one entry per `session-id`, the literal's string (as written), or null when its
// argument isn't a string literal.
export type ProgramSessions = { surveys: number; sessions: Array<string | null> };

const LITERALS = new Set(["STR", "NUM", "BOOL", "NULL"]);

export const programSessions = (code: unknown): ProgramSessions | null => {
  const pool = poolOf(code);
  if (!pool || !Object.hasOwn(pool, "root")) return null;
  const node = (id: unknown) => {
    const key = String(id);
    return Object.hasOwn(pool, key) && key !== "root" ? pool[key] : undefined;
  };
  const seen = new Set<string>();
  const stack = [String(pool.root)];
  let surveys = 0;
  const sessions: Array<string | null> = [];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const n = node(id);
    if (!n || typeof n !== "object") continue;
    if (n.tag === "SURVEY") surveys += 1;
    if (n.tag === "SESSION_ID") {
      const arg = Array.isArray(n.elts) ? node(n.elts[0]) : undefined;
      sessions.push(arg?.tag === "STR" && Array.isArray(arg.elts) && typeof arg.elts[0] === "string" ? arg.elts[0] : null);
    }
    // A literal's elts are its value, never node references.
    if (Array.isArray(n.elts) && !LITERALS.has(n.tag)) {
      // Children in reverse, so they are visited in document order.
      for (const e of [...n.elts].reverse()) if (typeof e === "number") stack.push(String(e));
    }
  }
  return { surveys, sessions };
};

// ---------------------------------------------------------------------------
// The decision: which session an item's next program must carry.

export type ItemLike = { id?: string; lang?: string; code?: unknown; respondentSession?: unknown; taskId?: unknown } | null | undefined;
export type SessionPlan = { session: string; initialize: boolean };

// For a governed item. `itemId` is the item's id (a new item's, before its document has one).
// Throws RespondentSessionRefused when the session isn't demonstrated.
export const planSession = (item: ItemLike, itemId: string): SessionPlan => {
  const established = item?.respondentSession;
  if (established !== undefined && established !== null) {
    if (typeof established !== "string" || established.length === 0) throw refusal("respondent-session-unresolved");
    return { session: established, initialize: false };
  }
  // No session yet: demonstrated only by an empty item, or a program whose one survey carries
  // exactly the item's own id.
  const code = item?.code;
  if (code === undefined || code === null) {
    // A stored task with no recorded program can't be checked.
    if (item?.taskId) throw refusal("respondent-session-unresolved");
    return { session: itemId, initialize: true };
  }
  const found = programSessions(code);
  if (!found) throw refusal("respondent-session-unresolved");
  if (found.sessions.length === 0) throw refusal(found.surveys === 0 ? "respondent-session-unresolved" : "respondent-session-sessionless");
  if (found.surveys !== 1 || found.sessions.length !== 1 || found.sessions[0] === null) throw refusal("respondent-session-unresolved");
  if (found.sessions[0] !== itemId) throw refusal("respondent-session-historical-copy");
  return { session: itemId, initialize: true };
};

// The value to fold as `publicValues.itemId`: the item's session when governed, otherwise the
// item's own id, as today.
export const sessionFor = (item: ItemLike, itemId: string, lang: unknown = item?.lang): string =>
  governs(lang) ? planSession(item, itemId).session : itemId;

// A parsed program for a governed item: exactly one `session-id`, the literal session.
export const assertProgramSession = (code: unknown, session: string) => {
  const found = programSessions(code);
  if (!found) throw refusal("respondent-session-program-unavailable");
  if (found.sessions.length !== 1 || found.sessions[0] !== session) throw refusal("respondent-session-mismatch");
};

// At commit, inside the write's transaction, with the item as that transaction read it.
// Decides the session again from that read (the version and session the write lands on) and
// checks the program being written against it. Returns the fields to add to the write: the
// session, when this write establishes it. Not governed: nothing to add.
export const commitGuard = ({ item, itemId, lang, code, expected }: {
  item: ItemLike;
  itemId: string;
  lang: unknown;
  code: unknown;
  // The session the program was folded with, when the caller decided one earlier.
  expected?: string | null;
}): Record<string, string> => {
  if (!governs(lang)) return {};
  const plan = planSession(item, itemId);
  if (expected !== undefined && expected !== null && expected !== plan.session) throw refusal("respondent-session-changed");
  if (code === undefined || code === null) throw refusal("respondent-session-program-unavailable");
  assertProgramSession(code, plan.session);
  return plan.initialize ? { [RESPONDENT_SESSION_FIELD]: plan.session } : {};
};

// A copy (share, claim) never carries the source's session: it is a new respondent.
export const withoutRespondentSession = <T extends Record<string, any>>(doc: T): T => {
  const copy = { ...doc };
  delete copy[RESPONDENT_SESSION_FIELD];
  return copy;
};

// Copy, Share and claim of a governed item aren't supported yet (they need a fresh
// reconstruction or a rebinding): refused, so none can bypass the session rules.
export const copyRefused = (lang: unknown) => governs(lang);

// The session a producer should fold for `itemId` (generation, the editor's parse), read from
// the caller's own item: null when nothing is governed (fold the item's id, as today), the
// session otherwise. Refused (RespondentSessionRefused) when it isn't demonstrated. An item
// the caller can't see, or one not created yet, is planned as new; the commit decides again.
export const respondentSessionForRequest = async ({ auth, itemId, lang }: {
  auth: { uid?: string; freePlan?: boolean; sessionNamespace?: string } | null | undefined;
  itemId: unknown;
  lang: unknown;
}): Promise<string | null> => {
  if (!governs(lang) || typeof itemId !== "string" || !itemId) return null;
  let item: ItemLike = null;
  if (auth?.uid) {
    const data = (await db().doc(`users/${auth.uid}/items/${itemId}`).get()).data() ?? null;
    item = data && isItemVisibleToFreePlan(data, auth as any, { byId: true }) ? data : null;
  }
  return planSession(item, itemId).session;
};
