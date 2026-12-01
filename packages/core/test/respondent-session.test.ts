// The respondent-session foundation (respondent-session.ts), over folded L0182 pools as the
// parser writes them: no Firestore, no network. Against the emulator, with real parses:
// tests/baseline/respondent-sessions.test.ts.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";
import {
  RespondentSessionRefused,
  assertProgramSession,
  commitGuard,
  governedWrite,
  governs,
  isRespondentBound,
  planSession,
  surveySessions,
  surveyForm,
  withoutRespondentSession,
  type TaskHead,
} from "../src/respondent-session.js";
import { attestedWorkspace } from "../src/lib/workspace-attestation.js";
import { mintSessionToken } from "../src/lib/free-plan-session-token.js";

// A folded pool: `survey [id "<id>" session-id <session> response [choices ["a"]]]..` by
// default, with `attrs` appended to the survey's list and `wrap` replacing its argument.
const pool = ({ session = "item-1" as string | null, extra = [] as any[], surveys = 1, wrapSurveyArg = false } = {}) => {
  const p: Record<string, any> = { "3": { tag: "STR", elts: ["civic-priorities"] }, "13": { tag: "ID", elts: [3] } };
  const attrs: number[] = [13];
  if (session !== null) {
    p["10"] = { tag: "STR", elts: [session] };
    p["11"] = { tag: "SESSION_ID", elts: [10] };
    attrs.push(11);
  }
  p["50"] = { tag: "STR", elts: ["a"] };
  p["51"] = { tag: "LIST", elts: [50] };
  p["52"] = { tag: "CHOICES", elts: [51] };
  p["53"] = { tag: "LIST", elts: [52] };
  p["54"] = { tag: "RESPONSE", elts: [53] };
  attrs.push(54);
  let next = 60;
  for (const node of extra) {
    const id = next++;
    p[String(id)] = node(p, () => next++);
    attrs.push(id);
  }
  p["15"] = { tag: "LIST", elts: attrs };
  if (wrapSurveyArg) {
    p["70"] = { tag: "NUM", elts: ["1"] };
    p["71"] = { tag: "GET", elts: [70, 15] };
  }
  p["16"] = { tag: "SURVEY", elts: [wrapSurveyArg ? 71 : 15] };
  const exprs = [16];
  if (surveys === 2) {
    p["40"] = { tag: "SURVEY", elts: [15] };
    exprs.push(40);
  }
  p["18"] = { tag: "EXPRS", elts: exprs };
  p["19"] = { tag: "PROG", elts: [18] };
  p.root = 19;
  return p;
};
// `{sessionId: "other"}` in the attribute list.
const record = (p: Record<string, any>, id: () => number) => {
  const k = id(); const v = id(); const b = id();
  p[String(k)] = { tag: "STR", elts: ["sessionId"] };
  p[String(v)] = { tag: "STR", elts: ["other-session"] };
  p[String(b)] = { tag: "BINDING", elts: [k, v] };
  return { tag: "RECORD", elts: [b] };
};
const head = (code: unknown, taskId = "t1", lang = "0182"): TaskHead => ({ taskId, lang, code });

const refused = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: any) => e instanceof RespondentSessionRefused && e.reason === reason);

let saved: string | undefined;
beforeEach(() => { saved = process.env.RESPONDENT_SESSIONS; process.env.RESPONDENT_SESSIONS = "on"; });
afterEach(() => { if (saved === undefined) delete process.env.RESPONDENT_SESSIONS; else process.env.RESPONDENT_SESSIONS = saved; });

test("only L0182 is respondent-bound, and only with the flag on", () => {
  assert.equal(isRespondentBound("0182"), true);
  assert.equal(isRespondentBound("L0182"), true);
  assert.equal(isRespondentBound("0180"), false);
  assert.equal(isRespondentBound(null), false);
  assert.equal(governs("0182"), true);
  process.env.RESPONDENT_SESSIONS = "off";
  assert.equal(governs("0182"), false);
});

test("a session is read only from one supported survey with literal attributes", () => {
  assert.deepEqual(surveySessions(pool()), ["item-1"]);
  assert.deepEqual(surveySessions(JSON.stringify(pool())), ["item-1"]);
  assert.deepEqual(surveySessions(pool({ session: null })), []);
  // A record in the attribute list can supply the compiler's session: unsupported.
  assert.equal(surveySessions(pool({ extra: [record] })), null);
  // A computed survey argument (`survey get 1 [...]`): unsupported.
  assert.equal(surveySessions(pool({ wrapSurveyArg: true })), null);
  // Two surveys, two sessions, a computed session, an unknown word: unsupported or counted.
  assert.equal(surveySessions(pool({ surveys: 2 })), null);
  assert.deepEqual(surveySessions(pool({ extra: [(p: any, id: () => number) => { const s = id(); p[String(s)] = { tag: "STR", elts: ["x"] }; return { tag: "SESSION_ID", elts: [s] }; }] })), ["item-1", "x"]);
  assert.equal(surveySessions(pool({ extra: [(p: any, id: () => number) => { const s = id(); p[String(s)] = { tag: "GET_VAL_PUBLIC", elts: [3] }; return { tag: "SESSION_ID", elts: [s] }; }] })), null);
  assert.equal(surveySessions(pool({ extra: [(p: any, id: () => number) => { const s = id(); p[String(s)] = { tag: "STR", elts: ["x"] }; return { tag: "PRINT", elts: [s] }; }] })), null);
  // A computation inside the response.
  assert.equal(surveySessions(pool({ extra: [(p: any, id: () => number) => { const r = id(); p[String(r)] = record(p, id); const l = id(); p[String(l)] = { tag: "LIST", elts: [r] }; return { tag: "RESPONSE", elts: [l] }; }] })), null);
  // A literal whose value looks like a node id is only a value.
  assert.deepEqual(surveySessions(pool({ session: "16" })), ["16"]);
  assert.equal(surveySessions("not json"), null);
  assert.equal(surveySessions({ "1": { tag: "STR", elts: ["x"] } }), null);
});

// A response whose list is built by `build`, which returns the response list's node id.
const withResponse = (build: (p: any, id: () => number) => number) =>
  pool({ extra: [(p: any, id: () => number) => ({ tag: "RESPONSE", elts: [build(p, id)] })] });
// A pool that counts its node reads and stops a walk that does more than `budget` of them, so
// a regression to exponential work fails at once instead of blocking the event loop.
const metered = (p: Record<string, any>, budget = 20_000) => {
  let reads = 0;
  const counted = new Proxy(p, {
    get(target, key) {
      if (key !== "root" && ++reads > budget) throw new Error(`more than ${budget} node reads`);
      return Reflect.get(target, key);
    },
  });
  return { counted, reads: () => reads };
};
// `n` lists, each holding its predecessor twice, over one literal: 2^n paths, n + 1 nodes.
const doubling = (n: number) => (p: any, id: () => number) => {
  let prev = id();
  p[String(prev)] = { tag: "STR", elts: ["a"] };
  for (let i = 0; i < n; i++) {
    const l = id();
    p[String(l)] = { tag: "LIST", elts: [prev, prev] };
    prev = l;
  }
  return prev;
};

test("validation work is linear in the pool, whatever it shares or cycles", () => {
  // The review's reproduction: 45 doubly shared lists (about 2^45 paths), under the depth limit.
  const shared = metered(withResponse(doubling(45)));
  assert.deepEqual(surveySessions(shared.counted), ["item-1"]);
  assert.ok(shared.reads() < 500, `${shared.reads()} reads`);
  // Shared past the depth limit: refused, also in linear work.
  const deep = metered(withResponse(doubling(70)));
  assert.equal(surveySessions(deep.counted), null);
  assert.ok(deep.reads() < 500, `${deep.reads()} reads`);
  // A shared node reached first shallow and then deep counts at its deepest: exactly at the
  // limit is accepted, one past it refused.
  const chain = (n: number, tail: number) => (p: any, id: () => number) => {
    let prev = tail;
    for (let i = 0; i < n; i++) { const l = id(); p[String(l)] = { tag: "LIST", elts: [prev] }; prev = l; }
    return prev;
  };
  const sharedTail = (deepBy: number) => withResponse((p, id) => {
    const t = doubling(1)(p, id); // height 1
    const deepSide = chain(deepBy, t)(p, id);
    const top = id();
    p[String(top)] = { tag: "LIST", elts: [t, deepSide] };
    return top;
  });
  // top at depth 0, the chain's lists at 1..deepBy, t below them, its literal at deepBy + 2.
  assert.deepEqual(surveySessions(sharedTail(62)), ["item-1"]);
  assert.equal(surveySessions(sharedTail(63)), null);
  // Cycles: a list holding itself, two lists holding each other, a word over its own list.
  assert.equal(surveySessions(metered(withResponse((p, id) => { const l = id(); p[String(l)] = { tag: "LIST", elts: [l] }; return l; })).counted), null);
  assert.equal(surveySessions(metered(withResponse((p, id) => {
    const a = id(); const b = id();
    p[String(a)] = { tag: "LIST", elts: [b] };
    p[String(b)] = { tag: "LIST", elts: [a] };
    return a;
  })).counted), null);
  assert.equal(surveySessions(metered(withResponse((p, id) => {
    const l = id(); const w = id();
    p[String(l)] = { tag: "LIST", elts: [w] };
    p[String(w)] = { tag: "CHOICES", elts: [l] };
    return l;
  })).counted), null);
  // A cycle after a valid shared prefix, and many responses over one shared value.
  assert.equal(surveySessions(metered(withResponse((p, id) => {
    const v = doubling(30)(p, id); const c = id();
    p[String(c)] = { tag: "LIST", elts: [c] };
    const top = id();
    p[String(top)] = { tag: "LIST", elts: [v, v, c] };
    return top;
  })).counted), null);
  let value: number | undefined;
  const many = metered(pool({ extra: Array.from({ length: 200 }, () => (p: any, id: () => number) => {
    value ??= doubling(40)(p, id);
    return { tag: "RESPONSE", elts: [value] };
  }) }));
  assert.deepEqual(surveySessions(many.counted), ["item-1"]);
  assert.ok(many.reads() < 2_000, `${many.reads()} reads`);
});

test("a new item starts its own session; an established one is kept", () => {
  assert.deepEqual(planSession(null, "item-1"), { session: "item-1", initialize: true });
  assert.deepEqual(planSession({ id: "item-1" }, "item-1"), { session: "item-1", initialize: true });
  assert.deepEqual(planSession({ respondentSession: "S", taskId: "t1" }, "T"), { session: "S", initialize: false });
  refused(() => planSession({ respondentSession: "" }, "T"), "respondent-session-unresolved");
});

test("initialized only from the canonical task's evidence, never the cached code", () => {
  // The cached code says item-1, but the canonical task carries another session.
  refused(() => planSession({ taskId: "t1", code: pool({ session: "item-1" }) }, "item-1", head(pool({ session: "item-0" }))), "respondent-session-historical-copy");
  assert.deepEqual(planSession({ taskId: "t1", code: pool({ session: "item-0" }) }, "item-1", head(pool({ session: "item-1" }))), { session: "item-1", initialize: true });
  // No evidence, evidence for another task, or a cached program with no task: never initialized.
  refused(() => planSession({ taskId: "t1", code: pool() }, "item-1"), "respondent-session-unverified");
  refused(() => planSession({ taskId: "t1", code: pool() }, "item-1", head(pool(), "t2")), "respondent-session-unverified");
  refused(() => planSession({ code: pool() }, "item-1"), "respondent-session-unverified");
  // A task in another language.
  refused(() => planSession({ taskId: "t1" }, "item-1", head(pool(), "t1", "0175")), "respondent-session-language-mismatch");
  refused(() => planSession({ taskId: "t1" }, "item-1", head(pool({ session: null }))), "respondent-session-sessionless");
  refused(() => planSession({ taskId: "t1" }, "item-1", head(pool({ extra: [record] }))), "respondent-session-unresolved");
});

test("a program must be the supported survey carrying the session exactly once", () => {
  assertProgramSession(pool({ session: "S" }), "S");
  refused(() => assertProgramSession(pool({ session: "T" }), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(pool({ session: null }), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(pool({ session: "S", extra: [record] }), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(pool({ session: "S", wrapSurveyArg: true }), "S"), "respondent-session-mismatch");
  refused(() => assertProgramSession(null, "S"), "respondent-session-program-unavailable");
});

test("whether a write is governed comes from the program's canonical language, which must agree with the label", () => {
  assert.equal(governedWrite({ item: { taskId: "t" }, label: "0182", canonical: "0182" }), true);
  assert.equal(governedWrite({ item: { taskId: "t" }, label: "0175", canonical: "0175" }), false);
  // An L0182 program labelled L0175 (and the reverse) on an existing item: refused.
  refused(() => governedWrite({ item: { taskId: "t" }, label: "0175", canonical: "0182" }), "respondent-session-language-mismatch");
  refused(() => governedWrite({ item: { taskId: "t" }, label: "0182", canonical: "0175" }), "respondent-session-language-mismatch");
  refused(() => governedWrite({ item: { respondentSession: "S" }, label: "0175", canonical: "0175" }), "respondent-session-language-mismatch");
  // A new item's label follows its first program.
  assert.equal(governedWrite({ item: {}, label: "0175", canonical: "0182" }), true);
  // Unknown canonical language: refused, whatever the label.
  refused(() => governedWrite({ item: { taskId: "t" }, label: "0175", canonical: null }), "respondent-session-program-unavailable");
  process.env.RESPONDENT_SESSIONS = "off";
  assert.equal(governedWrite({ item: { taskId: "t" }, label: "0175", canonical: "0182" }), false);
});

test("the commit decides again from the item it read, and its evidence must name the task it still holds", () => {
  const base = { label: "0182", canonical: "0182", itemId: "T" };
  assert.deepEqual(commitGuard({ ...base, item: {}, code: pool({ session: "T" }) }), { respondentSession: "T" });
  assert.deepEqual(commitGuard({ ...base, item: { respondentSession: "S", taskId: "t" }, code: pool({ session: "S" }), expected: "S" }), {});
  refused(() => commitGuard({ ...base, item: { respondentSession: "S2", taskId: "t" }, code: pool({ session: "S" }), expected: "S" }), "respondent-session-changed");
  // Demonstrated from t1, but the item moved to t2 before the commit.
  refused(() => commitGuard({ ...base, item: { taskId: "t2" }, code: pool({ session: "T" }), evidence: head(pool({ session: "T" }), "t1") }), "respondent-session-unverified");
  assert.deepEqual(commitGuard({ ...base, item: { taskId: "t1" }, code: pool({ session: "T" }), evidence: head(pool({ session: "T" }), "t1") }), { respondentSession: "T" });
  refused(() => commitGuard({ ...base, item: { respondentSession: "S", taskId: "t" }, code: undefined }), "respondent-session-program-unavailable");
  assert.deepEqual(commitGuard({ item: { taskId: "t" }, itemId: "T", label: "0180", canonical: "0180", code: pool({ session: "Y" }) }), {});
});

test("copies never carry the source's session", () => {
  assert.deepEqual(withoutRespondentSession({ id: "a", respondentSession: "S", lang: "0182" }), { id: "a", lang: "0182" });
});

test("a workspace is attested only by a signed credential covering it", async () => {
  const salt = process.env.FREE_PLAN_NAMESPACE_SALT;
  process.env.FREE_PLAN_NAMESPACE_SALT = "test-salt";
  try {
    const token = await mintSessionToken({ sessionNamespace: "ws-a", sessionUuid: "u-1" });
    assert.equal(await attestedWorkspace(token, "ws-a"), "ws-a");
    assert.equal(await attestedWorkspace(token), "ws-a");
    assert.equal(await attestedWorkspace(token, "ws-b"), null);
    // The legacy raw uuid is never proof.
    assert.equal(await attestedWorkspace("6f1c2c64-9d1a-4f6e-8a2b-1c2d3e4f5a6b", "ws-a"), null);
    const sign = (aud: string, key: string, exp: string | number = "1h") => new SignJWT({ sessionNamespace: "ws-a", sessionUuid: "u-1" })
      .setProtectedHeader({ alg: "HS256" }).setAudience(aud).setIssuedAt(typeof exp === "number" ? 1 : Math.floor(Date.now() / 1000))
      .setExpirationTime(exp).sign(new TextEncoder().encode(key));
    assert.equal(await attestedWorkspace(await sign("graffiticode-session", "another-salt"), "ws-a"), null);
    assert.equal(await attestedWorkspace(await sign("graffiticode-claim", "test-salt"), "ws-a"), null);
    assert.equal(await attestedWorkspace(await sign("graffiticode-session", "test-salt", 2), "ws-a"), null);
    assert.equal(await attestedWorkspace(`${token.slice(0, -2)}xx`, "ws-a"), null);
    assert.equal(await attestedWorkspace(undefined, "ws-a"), null);
  } finally {
    if (salt === undefined) delete process.env.FREE_PLAN_NAMESPACE_SALT; else process.env.FREE_PLAN_NAMESPACE_SALT = salt;
  }
});

test("the survey form: its one id, its sessions and whether it holds a response", () => {
  assert.deepEqual(surveyForm(pool()), { id: "civic-priorities", sessions: ["item-1"], responses: 1 });
  assert.deepEqual(surveyForm(pool({ session: null })), { id: "civic-priorities", sessions: [], responses: 1 });
  assert.equal(surveyForm(pool({ surveys: 2 })), null);
  assert.equal(surveyForm(pool({ extra: [record] })), null);
});
