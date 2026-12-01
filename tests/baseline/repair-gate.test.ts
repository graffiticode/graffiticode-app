// Error handling 3e, through the actual generation job and its repair loop:
// only the program's own errors reach code repair. A refused credential, an
// outage, a lost answer, a refusal and a compiler's invalid output make no
// repair call; the generation fails with that failure, structured, on the
// item. A source error is still repaired.
//
// Repair calls are counted against a clean run: generation can make other
// model calls (routing, summaries), and a repair is one more.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, DEFAULT_PROGRAM, type Harness, type DataResponder } from "./harness";
import { generate, ok } from "./helpers";

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h?.stop(); });
beforeEach(async () => { await h.resetFirestore(); });

const alice = { token: userToken("alice") };
const envelope = (body: Record<string, unknown>): DataResponder => () => ({ status: 200, body: { status: "success", data: { data: null, ...body } } });

// One generation with GET /data answering `data`: the model calls it made and
// the item it left.
async function run(data?: DataResponder) {
  if (data) h.setData(data);
  const before = h.llmRequests.length;
  const started = ok(await generate(h, alice, {})).startCodeGeneration;
  const calls = h.llmRequests.length - before;
  const item = (await h.db.doc(`users/alice/items/${started.itemId}`).get()).data()!;
  return { calls, item };
}

let clean: number;
beforeEach(async () => {
  if (clean === undefined) {
    const r = await run();
    assert.equal(r.item.generationStatus, "ready");
    clean = r.calls;
    await h.resetFirestore();
  }
});

const NONE = { action: "none", operation: null };
const cases: Array<[string, DataResponder, Record<string, unknown>]> = [
  ["an authentication refusal", envelope({ refused: true, errors: [{ message: "Language server refused the call (401, bad-token)", from: -1, to: -1, code: "bad-token", category: "authentication", status: 401 }] }),
    { code: "bad-token", retryable: false, recovery: NONE }],
  ["an outage (no answer)", () => ({ status: 503, body: { status: "error", error: { message: "down" } } }),
    { code: "verification-failed", retryable: true, recovery: NONE }],
  ["a lost answer", envelope({ responseLost: true, errors: [{ message: "Language server error: socket hang up", from: -1, to: -1 }] }),
    { code: "compile-response-lost", retryable: true, recovery: NONE }],
  ["a refusal with its reason and recovery", envelope({ refused: true, errors: [{ message: "Error: permission denied (not-granted)", from: -1, to: -1, code: "not-granted", category: "permission", reason: "not-granted", recovery: { action: "change-connection", operation: null } }] }),
    { code: "not-granted", retryable: false, recovery: { action: "change-connection", operation: null } }],
  ["a compiler's schema error", envelope({ errors: [{ message: "Compiler output doesn't match its schema", from: -1, to: -1, internal: true, kind: "schema" }] }),
    { code: "compiler-output-invalid", retryable: false, recovery: NONE }],
  // The envelope's flag is checked before any diagnostic, even one that says edit-source.
  ["a lost answer whose diagnostic says edit-source", envelope({ responseLost: true, errors: [{ message: "x", from: -1, to: -1, recovery: { action: "edit-source", operation: null } }] }),
    { code: "compile-response-lost", retryable: true, recovery: NONE }],
  // An explicit recovery decides over the legacy signals: no category, but reauthenticate.
  ["an unclassified diagnostic whose recovery is reauthenticate", envelope({ errors: [{ message: "Sign in again.", from: -1, to: -1, reason: "token-expired", recovery: { action: "reauthenticate", operation: null } }] }),
    { code: "token-expired", retryable: false, recovery: { action: "reauthenticate", operation: null } }],
];

for (const [name, data, failure] of cases) {
  test(`${name}: no repair call, and the generation fails with it, structured`, async () => {
    const { calls, item } = await run(data);
    assert.equal(calls, clean, `repair was called for ${name}`);
    assert.equal(item.generationStatus, "failed");
    assert.equal(typeof item.generationError, "string");
    assert.deepEqual({ code: item.generationFailure?.code, retryable: item.generationFailure?.retryable, recovery: item.generationFailure?.recovery }, failure);
    assert.equal(typeof item.generationFailure.message, "string");
  });
}

// Review of #151 (1): the envelope's lost/refused flag decides before
// success and before any origin mark.
test("a lost answer with no errors is never a success: no repair, and it fails", async () => {
  const { calls, item } = await run(envelope({ responseLost: true, errors: [] }));
  assert.equal(calls, clean);
  assert.equal(item.generationStatus, "failed");
  assert.equal(item.generationFailure?.code, "compile-response-lost");
  assert.equal(item.generationFailure?.retryable, true);
});

test("a lost answer marked as the source's is still not repaired", async () => {
  const { calls, item } = await run(envelope({ responseLost: true, origin: "source", errors: [{ message: "Undefined reference 'foo'.", from: 0, to: 3 }] }));
  assert.equal(calls, clean);
  assert.equal(item.generationFailure?.code, "compile-response-lost");
});

// Review of #151 (3): an HTTP refusal keeps its status, reason and recovery.
test("an HTTP 401 token-expired is recorded as itself: reauthenticate, not a retryable outage", async () => {
  const { calls, item } = await run(() => ({
    status: 401,
    body: { status: "error", error: { code: 401, message: "the token has expired", reason: "token-expired", category: "authentication", version: 1, recovery: { action: "reauthenticate", operation: null } } },
  }));
  assert.equal(calls, clean);
  assert.deepEqual({ code: item.generationFailure?.code, retryable: item.generationFailure?.retryable, recovery: item.generationFailure?.recovery, message: item.generationFailure?.message },
    { code: "token-expired", retryable: false, recovery: { action: "reauthenticate", operation: null }, message: "the token has expired" });
});

// Review of #151 (round 2): a connection that ends mid-body is a lost answer,
// retryable, never a permanent failure.
test("a 200 whose body is cut off mid-stream: no repair, and it fails retryably as a lost answer", async () => {
  const { calls, item } = await run(() => ({ status: 200, body: null, cutAfter: '{"status":"success","data":{"data":null,"err' }));
  assert.equal(calls, clean);
  assert.equal(item.generationStatus, "failed");
  assert.deepEqual({ code: item.generationFailure?.code, retryable: item.generationFailure?.retryable, recovery: item.generationFailure?.recovery },
    { code: "compile-response-lost", retryable: true, recovery: { action: "none", operation: null } });
});

// Review of #151 (round 3): the response's content never reaches the logs,
// whatever is wrong with it.
test("a malformed or cut-off answer's content never reaches the logs", async () => {
  // Short enough to survive V8's quoting, which keeps a bad body's first ten characters.
  const SENTINEL = "SNTL151";
  const seen: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map(m => console[m]);
  methods.forEach((m, i) => { console[m] = (...args: unknown[]) => { seen.push(args.map(a => { try { return typeof a === "string" ? a : a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a); } catch { return String(a); } }).join(" ")); saved[i].apply(console, args); }; });
  try {
    // A complete body that isn't JSON (the parser's message quotes it), and one cut off mid-stream.
    const malformed = await run(() => ({ status: 200, body: null, raw: `${SENTINEL} is not JSON` }));
    const cut = await run(() => ({ status: 200, body: null, cutAfter: `{"status":"success","data":{"secret":"${SENTINEL}` }));
    for (const { calls, item } of [malformed, cut]) {
      assert.equal(calls, clean);
      assert.equal(item.generationFailure?.code, "compile-response-lost");
      assert.equal(item.generationFailure?.retryable, true);
      assert.ok(!JSON.stringify(item).includes(SENTINEL), "the sentinel reached the item");
    }
  } finally {
    methods.forEach((m, i) => { console[m] = saved[i]; });
  }
  assert.ok(seen.some(line => line.includes("body lost")), "the marker was logged");
  assert.deepEqual(seen.filter(line => line.includes(SENTINEL)), []);
});

// Review of #151 (4): the failure is the one that stopped repair, not the
// first structured diagnostic.
test("mixed diagnostics record the blocking one, not a source error before it", async () => {
  const { calls, item } = await run(envelope({ errors: [
    { message: "Fix this line.", from: 0, to: 3, reason: "source-error", recovery: { action: "edit-source", operation: null } },
    { message: "Sign in again.", from: -1, to: -1, reason: "token-expired", recovery: { action: "reauthenticate", operation: null } },
  ] }));
  assert.equal(calls, clean);
  assert.deepEqual({ code: item.generationFailure?.code, recovery: item.generationFailure?.recovery, message: item.generationFailure?.message },
    { code: "token-expired", recovery: { action: "reauthenticate", operation: null }, message: "Sign in again." });
});

test("a source error still reaches repair", async () => {
  const { calls } = await run(envelope({ errors: [{ message: "Undefined reference 'foo'.", from: 0, to: 3 }] }));
  assert.ok(calls > clean, `expected a repair call: ${calls} vs ${clean}`);
});

test("an explicit edit-source recovery is repaired, though its category says unavailable", async () => {
  const { calls } = await run(envelope({ errors: [{ message: "Fix the program.", from: 0, to: 3, category: "unavailable", recovery: { action: "edit-source", operation: null } }] }));
  assert.ok(calls > clean, `expected a repair call: ${calls} vs ${clean}`);
});

test("a real syntax error from the parser still reaches repair, and the repaired program lands", async () => {
  // The model's first answer doesn't parse; every later one is the valid program.
  let answers = 0;
  h.setLlm(() => (answers++ === 0 ? "```\nthis is ( not a program\n```" : "```\n" + DEFAULT_PROGRAM + "\n```"));
  const { calls, item } = await run();
  assert.ok(calls > clean, `expected a repair call: ${calls} vs ${clean}`);
  assert.equal(item.generationStatus, "ready");
});
