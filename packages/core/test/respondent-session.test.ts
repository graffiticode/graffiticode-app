// The respondent-session foundation (respondent-session.ts), over folded L0182 pools as the
// parser writes them: no Firestore, no network.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";
import {
  RespondentSessionRefused,
  assertProgramSession,
  commitGuard,
  copyRefused,
  governs,
  isRespondentBound,
  planSession,
  programSessions,
  sessionFor,
  withoutRespondentSession,
} from "../src/respondent-session.js";
import { attestedWorkspace } from "../src/lib/workspace-attestation.js";
import { mintSessionToken } from "../src/lib/free-plan-session-token.js";

// A folded `survey [id "<id>" session-id <session> ...]..` pool, as @graffiticode/parser emits it.
const survey = (session: string | null | { computed: true }, { id = "civic-priorities", surveys = 1, extraSession = false } = {}) => {
  const pool: Record<string, any> = { "3": { tag: "STR", elts: [id] }, "13": { tag: "ID", elts: [3] } };
  const attrs = [13];
  if (session !== null) {
    pool["10"] = typeof session === "string" ? { tag: "STR", elts: [session] } : { tag: "GET", elts: [3] };
    pool["11"] = { tag: "SESSION_ID", elts: [10] };
    attrs.push(11);
  }
  if (extraSession) {
    pool["30"] = { tag: "STR", elts: ["other"] };
    pool["31"] = { tag: "SESSION_ID", elts: [30] };
    attrs.push(31);
  }
  pool["15"] = { tag: "LIST", elts: attrs };
  pool["16"] = { tag: "SURVEY", elts: [15] };
  const exprs = [16];
  if (surveys === 2) {
    pool["40"] = { tag: "SURVEY", elts: [15] };
    exprs.push(40);
  }
  pool["18"] = { tag: "EXPRS", elts: exprs };
  pool["19"] = { tag: "PROG", elts: [18] };
  pool.root = 19;
  return pool;
};

const refused = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: any) => e instanceof RespondentSessionRefused && e.reason === reason);

let saved: string | undefined;
beforeEach(() => { saved = process.env.RESPONDENT_SESSIONS; process.env.RESPONDENT_SESSIONS = "on"; });
afterEach(() => { if (saved === undefined) delete process.env.RESPONDENT_SESSIONS; else process.env.RESPONDENT_SESSIONS = saved; });

test("only L0182 is respondent-bound, and only with the flag on", () => {
  assert.equal(isRespondentBound("0182"), true);
  assert.equal(isRespondentBound("L0182"), true);
  assert.equal(isRespondentBound("0180"), false);
  assert.equal(governs("0182"), true);
  process.env.RESPONDENT_SESSIONS = "off";
  assert.equal(governs("0182"), false);
  delete process.env.RESPONDENT_SESSIONS;
  assert.equal(governs("0182"), false);
});

test("reads the program's surveys and sessions, literal or computed, from the root only", () => {
  assert.deepEqual(programSessions(survey("item-1")), { surveys: 1, sessions: ["item-1"] });
  assert.deepEqual(programSessions(JSON.stringify(survey("item-1"))), { surveys: 1, sessions: ["item-1"] });
  assert.deepEqual(programSessions(survey(null)), { surveys: 1, sessions: [] });
  assert.deepEqual(programSessions(survey({ computed: true })), { surveys: 1, sessions: [null] });
  assert.deepEqual(programSessions(survey("a", { extraSession: true })), { surveys: 1, sessions: ["a", "other"] });
  // An unreachable node isn't the program's.
  assert.deepEqual(programSessions({ ...survey("a"), "99": { tag: "SESSION_ID", elts: [3] } }), { surveys: 1, sessions: ["a"] });
  // A literal whose value looks like a node id is still only a value.
  assert.deepEqual(programSessions({ ...survey("16"), "99": { tag: "SESSION_ID", elts: [3] } }), { surveys: 1, sessions: ["16"] });
  assert.deepEqual(programSessions({ ...survey("99"), "99": { tag: "SURVEY", elts: [15] } }), { surveys: 1, sessions: ["99"] });
  assert.equal(programSessions("not json"), null);
  assert.equal(programSessions({ "1": { tag: "STR", elts: ["x"] } }), null);
});

test("a new item, or one with no program, starts its own session", () => {
  assert.deepEqual(planSession(null, "item-1"), { session: "item-1", initialize: true });
  assert.deepEqual(planSession({ id: "item-1" }, "item-1"), { session: "item-1", initialize: true });
});

test("an established session is kept, whatever the item's id", () => {
  assert.deepEqual(planSession({ respondentSession: "S", code: survey("S") }, "T"), { session: "S", initialize: false });
  refused(() => planSession({ respondentSession: "" }, "T"), "respondent-session-unresolved");
  refused(() => planSession({ respondentSession: 7 as any }, "T"), "respondent-session-unresolved");
});

test("initialized only where demonstrated: one survey carrying the item's own id", () => {
  assert.deepEqual(planSession({ code: survey("item-1") }, "item-1"), { session: "item-1", initialize: true });
  // A historical copy carries another item's session: never switched to this id.
  refused(() => planSession({ code: survey("item-0") }, "item-1"), "respondent-session-historical-copy");
  // A sessionless program never gets one added.
  refused(() => planSession({ code: survey(null) }, "item-1"), "respondent-session-sessionless");
  refused(() => planSession({ code: survey({ computed: true }) }, "item-1"), "respondent-session-unresolved");
  refused(() => planSession({ code: survey("item-1", { extraSession: true }) }, "item-1"), "respondent-session-unresolved");
  refused(() => planSession({ code: survey("item-1", { surveys: 2 }) }, "item-1"), "respondent-session-unresolved");
  refused(() => planSession({ code: "garbage" }, "item-1"), "respondent-session-unresolved");
  // A task with no recorded program can't be checked.
  refused(() => planSession({ taskId: "t1" }, "item-1"), "respondent-session-unresolved");
});

test("the folded value: the session when governed, the item's id otherwise", () => {
  assert.equal(sessionFor({ respondentSession: "S", lang: "0182" }, "T"), "S");
  assert.equal(sessionFor({ respondentSession: "S", lang: "0180" }, "T"), "T");
  process.env.RESPONDENT_SESSIONS = "off";
  assert.equal(sessionFor({ respondentSession: "S", lang: "0182" }, "T"), "T");
});

test("a program must carry the session exactly once, as a literal", () => {
  assertProgramSession(survey("S"), "S");
  refused(() => assertProgramSession(survey("T"), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(survey(null), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(survey({ computed: true }), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(survey("S", { extraSession: true }), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(null, "S"), "respondent-session-program-unavailable");
});

test("the commit decides again from the item it read, and establishes the session once", () => {
  // A new item: the session is written with its first program.
  assert.deepEqual(commitGuard({ item: {}, itemId: "T", lang: "0182", code: survey("T") }), { respondentSession: "T" });
  // An established one: nothing to add.
  assert.deepEqual(commitGuard({ item: { respondentSession: "S" }, itemId: "T", lang: "0182", code: survey("S"), expected: "S" }), {});
  // The session moved between the fold and the commit.
  refused(() => commitGuard({ item: { respondentSession: "S2" }, itemId: "T", lang: "0182", code: survey("S"), expected: "S" }), "respondent-session-changed");
  // Unchecked programs are never written.
  refused(() => commitGuard({ item: { respondentSession: "S" }, itemId: "T", lang: "0182", code: undefined }), "respondent-session-program-unavailable");
  refused(() => commitGuard({ item: { code: survey("X") }, itemId: "T", lang: "0182", code: survey("T") }), "respondent-session-historical-copy");
  // Not governed: no check, nothing added.
  assert.deepEqual(commitGuard({ item: { code: survey("X") }, itemId: "T", lang: "0180", code: survey("Y") }), {});
  process.env.RESPONDENT_SESSIONS = "off";
  assert.deepEqual(commitGuard({ item: { code: survey("X") }, itemId: "T", lang: "0182", code: survey("Y") }), {});
});

test("copies never carry the source's session; governed copies are refused", () => {
  assert.deepEqual(withoutRespondentSession({ id: "a", respondentSession: "S", lang: "0182" }), { id: "a", lang: "0182" });
  assert.equal(copyRefused("0182"), true);
  assert.equal(copyRefused("0180"), false);
  process.env.RESPONDENT_SESSIONS = "off";
  assert.equal(copyRefused("0182"), false);
});

test("a workspace is attested only by a signed credential covering it", async () => {
  const salt = process.env.FREE_PLAN_NAMESPACE_SALT;
  process.env.FREE_PLAN_NAMESPACE_SALT = "test-salt";
  try {
    const token = await mintSessionToken({ sessionNamespace: "ws-a", sessionUuid: "u-1" });
    assert.equal(await attestedWorkspace(token, "ws-a"), "ws-a");
    assert.equal(await attestedWorkspace(token), "ws-a");
    // Another workspace: nothing.
    assert.equal(await attestedWorkspace(token, "ws-b"), null);
    // The legacy raw uuid is never proof.
    assert.equal(await attestedWorkspace("6f1c2c64-9d1a-4f6e-8a2b-1c2d3e4f5a6b", "ws-a"), null);
    // Forged: another key, another audience, tampered, missing.
    const other = await new SignJWT({ sessionNamespace: "ws-a", sessionUuid: "u-1" }).setProtectedHeader({ alg: "HS256" })
      .setAudience("graffiticode-session").setExpirationTime("1h").sign(new TextEncoder().encode("another-salt"));
    assert.equal(await attestedWorkspace(other, "ws-a"), null);
    const claimAudience = await new SignJWT({ sessionNamespace: "ws-a", sessionUuid: "u-1" }).setProtectedHeader({ alg: "HS256" })
      .setAudience("graffiticode-claim").setExpirationTime("1h").sign(new TextEncoder().encode("test-salt"));
    assert.equal(await attestedWorkspace(claimAudience, "ws-a"), null);
    assert.equal(await attestedWorkspace(`${token.slice(0, -2)}xx`, "ws-a"), null);
    assert.equal(await attestedWorkspace(undefined, "ws-a"), null);
    const expired = await new SignJWT({ sessionNamespace: "ws-a", sessionUuid: "u-1" }).setProtectedHeader({ alg: "HS256" })
      .setAudience("graffiticode-session").setIssuedAt(1).setExpirationTime(2).sign(new TextEncoder().encode("test-salt"));
    assert.equal(await attestedWorkspace(expired, "ws-a"), null);
  } finally {
    if (salt === undefined) delete process.env.FREE_PLAN_NAMESPACE_SALT; else process.env.FREE_PLAN_NAMESPACE_SALT = salt;
  }
});
