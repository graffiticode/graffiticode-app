// Reproduction (console NONBLOCKING_WRITES outbox probes, 2026-12-14): what a
// console L0176 generation does with the answers the real api gives for its two
// program shapes, with NONBLOCKING_WRITES on.
//
// The api's answers are reproduced in graffiticode packages/api/src/commands/
// outbox-write-path.spec.js against the real bridge, eligibility and Policy:
//   - GET /data, no connection, a program with `save-to-itembank`: a 200 whose
//     envelope's one error is `connection-required` (the bridge's refusal).
//   - POST /command v2 through the connection, a program without one: 409
//     `no-effects`, nothing allocated.
// Here the fake api answers exactly that, and the tests record what the
// console sends.
//
//   1. No save: the generation completes, and its outbox write is refused
//      no-effects and falls back to a compile through the connection. No 202,
//      no status read (probe 1's shape had it reached L0176). The effect is
//      done, and lastWrite records no effects ("none"), not a write.
//   2. A save, verified by its model (model-validation.ts): /data refuses
//      connection-required, GET /model reads each stage, and the generation is
//      ready, recorded as model validation. Nothing reaches /command or a
//      connection compile until the outbox runs; then one version 2 POST gets
//      202 and its status is read to completion.
//   3. A save whose model is unavailable: verification fails closed, the
//      generation fails, and nothing is written (probe 2's outcome).
//   4. A save whose model keeps a blocking diagnostic through repair: the
//      generation fails and nothing is written (so does a /data-verified one:
//      verification-unresolved.test.ts).
//   5. A save whose model answer is malformed (an empty object or an array
//      for a model, a model that isn't the answer's, malformed diagnostics):
//      the generation fails, and no write is queued.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { start, userToken, type Harness } from "./harness";
import { generate, ok } from "./helpers";

const HERE = path.dirname(fileURLToPath(import.meta.url));

let h: Harness;
let config: any;
let protocol: any;
before(async () => {
  h = await start();
  h.setStaticDir("0176", path.join(HERE, "fixtures/l0176-static"));
  config = await import("@graffiticode-app/core/config");
  protocol = await import("@graffiticode-app/core/generation-protocol");
});
after(async () => { config?.setCoreConfig(null); await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  await h.db.doc("system/generation-protocol").set({ minProtocol: 2 });
  protocol.resetProtocolFloorCache();
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
  config.setCoreConfig({ ...config.configFromEnv(), nonblockingWrites: true });
});
afterEach(() => config.setCoreConfig(null));

const alice = { token: userToken("alice") };
const PROMPT = "One Learnosity multiple-choice item: What is 2 + 2? Options 3, 4, 5; correct answer 4.";
const PREVIEW = 'set-var "lrn-id" get-val-public "itemId"\nitems [item [questions [mcq []] {}]] {}..';
const SAVE = 'set-var "lrn-id" get-val-public "itemId"\nsave-to-itembank items [item [questions [mcq []] {}]] {}..';
const fenced = (src: string) => "```\n" + src + "\n```";

const posts = () => h.calls.filter(c => c.method === "POST" && c.path === "/command");
const reads = () => h.calls.filter(c => c.method === "GET" && c.path.startsWith("/command/"));
const compiles = () => h.calls.filter(c => c.method === "POST" && c.path === "/compile");
const dataReads = () => h.calls.filter(c => c.method === "GET" && c.path.startsWith("/data"));
const versionOf = (c: { headers: Record<string, unknown> }) => c.headers["x-graffiticode-command-version"] ?? null;
const doc = async (p: string) => (await h.db.doc(p).get()).data();

// The api's answers (graffiticode outbox-write-path.spec.js, A and B).
const CONNECTION_REQUIRED = {
  status: 200,
  // Exactly the bridge's diagnostic (common diagnosticFor; asserted equal in the
  // api spec). Its recovery, none, makes it the request's failure, not the
  // program's, so repair stops: without it the gate would repair the program.
  body: { status: "success", data: { errors: [{ message: "Error: this chain writes through a connection; select one", from: -1, to: -1, code: "connection-required", category: "malformed", reason: "connection-required", recovery: { action: "none", operation: null } }] } },
};
const NO_EFFECTS = { status: 409, body: { status: "error", error: { code: 409, message: "command refused", reason: "no-effects", category: "malformed" }, data: null } };

async function generateL0176() {
  const g = ok(await generate(h, alice, { lang: "0176", prompt: PROMPT, modification: PROMPT })).startCodeGeneration;
  const { generationId } = h.jobPayloads.at(-1);
  return { itemId: g.itemId, generationId, effectId: `${generationId}:connection_write` };
}

test("1. no save: the outbox write is refused no-effects and falls back to a compile through the connection; no 202, no status read", async () => {
  h.setLlm(() => fenced(PREVIEW));
  h.setCommand(({ method }) => (method === "POST" ? NO_EFFECTS : { status: 404, body: { status: "error", error: { message: "no command" } } }));
  const { itemId, effectId } = await generateL0176();
  const item = await doc(`users/alice/items/${itemId}`);
  assert.equal(item.generationStatus, "ready");
  const effect = await doc(`effects/${effectId}`);
  assert.equal(effect.kind, "connection_write");
  assert.equal(effect.payload.connectionId, "conn-1");
  // One version 2 post with the effect's key, refused.
  assert.equal(posts().length, 1);
  assert.equal(versionOf(posts()[0]), "2");
  assert.equal(posts()[0].body.idempotencyKey, effect.payload.idempotencyKey);
  // No command: nothing to read, nothing queued.
  assert.equal(reads().length, 0);
  // The fallback: the same program compiled through the connection, with the same key.
  assert.equal(compiles().length, 1);
  assert.equal(compiles()[0].body.connectionId, "conn-1");
  assert.equal(compiles()[0].body.idempotencyKey, effect.payload.idempotencyKey);
  // The effect is done, and recorded as no effects: the preview compiled
  // through the connection and nothing was written (graffiticode-app#198).
  assert.equal(effect.state, "done");
  assert.equal(item.lastWrite.status, "none");
});

const modelOf = (over: Record<string, unknown> = {}) => ({ id, stage }: { id: string; stage: number }) => ({
  status: 200,
  body: { status: "success", data: {
    available: true, lang: "L0176", taskId: id, stage, stageCount: id.split("+").length, kind: "plan", revision: "rev-1", digest: `digest-${stage}`,
    model: { lang: "0176", kind: "plan", digest: `digest-${stage}`, program: { root: "save" } }, errors: [], ...over,
  } },
});
const modelReads = () => h.calls.filter(c => c.method === "GET" && c.path.startsWith("/model"));
const indexOf = (pred: (c: any) => boolean) => h.calls.findIndex(pred);
const V2_API = ({ method, version }: { method: string; version: string | null }) => {
  const answer = (outcome: string, status = 200) => ({ status, body: { status: "success", data: { commandId: "cmd-1", outcome, result: outcome === "completed" ? "available" : "none", statusUrl: "/command/cmd-1" }, error: null } });
  return method === "POST" ? (version === "2" ? answer("pending", 202) : answer("completed")) : answer("completed");
};

test("2. a save, validated by its model: ready, recorded as model validation; the outbox's write is version 2, 202, read to completion", async () => {
  h.setLlm(() => fenced(SAVE));
  h.setData(() => CONNECTION_REQUIRED);
  h.setModel(modelOf());
  h.setCommand(V2_API);
  const { itemId, effectId } = await generateL0176();
  const item = await doc(`users/alice/items/${itemId}`);
  assert.equal(item.generationStatus, "ready");
  assert.deepEqual(item.generationValidation, {
    kind: "model", executed: false, stages: 1, taskId: item.taskId,
    limits: "model validation only: no stage was run; runtime results and cross-stage compatibility are unverified",
  });
  // Verification: the connectionless read, then the model of every stage; no connection anywhere.
  const firstPost = indexOf(c => c.method === "POST" && c.path === "/command");
  assert.ok(firstPost > 0);
  const before = h.calls.slice(0, firstPost);
  assert.ok(before.some(c => c.method === "GET" && c.path.startsWith("/data")));
  assert.deepEqual(modelReads().map(c => new URL(c.path, "http://x").searchParams.get("stage")), ["0"]);
  assert.ok(before.every(c => !/[?&]connection=/.test(c.path)));
  assert.equal(before.filter(c => c.method === "POST" && c.path === "/compile").length, 0);
  // Then the outbox: one version 2 post with the effect's key, 202, read to completion.
  const effect = await doc(`effects/${effectId}`);
  assert.equal(effect.kind, "connection_write");
  assert.equal(posts().length, 1);
  assert.equal(versionOf(posts()[0]), "2");
  assert.equal(posts()[0].body.connectionId, "conn-1");
  assert.equal(posts()[0].body.idempotencyKey, effect.payload.idempotencyKey);
  assert.equal(reads().length, 1);
  assert.equal(compiles().length, 0);
  assert.equal(effect.state, "done");
  assert.equal(item.lastWrite.status, "ok");
});

test("3. a save whose model is unsupported: verification fails closed, the generation fails with nothing written", async () => {
  h.setLlm(() => fenced(SAVE));
  h.setData(() => CONNECTION_REQUIRED);
  h.setModel(modelOf({ available: false, reason: "model-inspection-unsupported", kind: null, revision: null, digest: null, model: null }));
  h.setCommand(() => ({ status: 500, body: { status: "error", error: { message: "no command expected" } } }));
  const { itemId, effectId } = await generateL0176();
  const item = await doc(`users/alice/items/${itemId}`);
  assert.equal(item.generationStatus, "failed");
  assert.match(String(item.generationError), /couldn't be validated/);
  assert.equal(item.generationValidation, undefined);
  assert.equal(await doc(`effects/${effectId}`), undefined);
  assert.equal(posts().length, 0);
  assert.equal(compiles().length, 0);
});

test("4. a save whose model keeps a blocking diagnostic through repair: the generation fails with nothing written", async () => {
  h.setLlm(() => fenced(SAVE));
  h.setData(() => CONNECTION_REQUIRED);
  h.setModel(modelOf({ model: null, errors: [{ message: "mcq needs options", from: 85, to: 88 }] }));
  h.setCommand(() => ({ status: 500, body: { status: "error", error: { message: "no command expected" } } }));
  const { itemId, effectId } = await generateL0176();
  const item = await doc(`users/alice/items/${itemId}`);
  assert.equal(item.generationStatus, "failed");
  assert.equal(item.generationValidation, undefined);
  assert.equal(await doc(`effects/${effectId}`), undefined);
  assert.equal(posts().length, 0);
  assert.equal(compiles().length, 0);
});

// Review of #197 (1): a model answer without a model's structure, or with
// diagnostics that aren't diagnostics, fails the generation; nothing is queued.
const MALFORMED: Array<[string, Record<string, unknown>]> = [
  ["an empty object for a model", { model: {} }],
  ["an array for a model", { model: [] }],
  ["a model whose digest isn't the answer's", { model: { lang: "0176", kind: "plan", digest: "another", program: {} } }],
  ["a plan model with no kind", { model: { digest: "digest-0" } }],
  ["a plan model of unknown kind", { model: { digest: "digest-0", kind: "unknown" } }],
  ["a plan model without its program", { model: { lang: "0176", kind: "plan", digest: "digest-0" } }],
  ["a model of another language", { model: { lang: "0177", kind: "plan", digest: "digest-0", program: {} } }],
  ["diagnostics that aren't a list", { errors: { message: "mcq needs options" } }],
  ["a null diagnostic", { errors: [null] }],
  ["a diagnostic with no message", { errors: [{ from: 85, to: 88 }] }],
  ["a diagnostic that is a string", { errors: ["mcq needs options"] }],
];
for (const [name, over] of MALFORMED) {
  test(`5. a save whose model answer has ${name}: the generation fails, with no write queued`, async () => {
    h.setLlm(() => fenced(SAVE));
    h.setData(() => CONNECTION_REQUIRED);
    h.setModel(modelOf(over));
    h.setCommand(() => ({ status: 500, body: { status: "error", error: { message: "no command expected" } } }));
    const { itemId, effectId } = await generateL0176();
    const item = await doc(`users/alice/items/${itemId}`);
    assert.equal(item.generationStatus, "failed");
    assert.equal(item.generationFailure?.code, "model-malformed");
    assert.equal(item.generationValidation, undefined);
    assert.equal(await doc(`effects/${effectId}`), undefined);
    assert.equal(posts().length, 0);
    assert.equal(compiles().length, 0);
  });
}

// Review of #197 (round 2): a value model whose value is null is a model.
test("6. a save whose model is a value model with a null value: ready, recorded as model validation", async () => {
  h.setLlm(() => fenced(SAVE));
  h.setData(() => CONNECTION_REQUIRED);
  h.setModel(modelOf({ kind: "value", digest: "digest-0", model: { lang: "0176", kind: "value", digest: "digest-0", value: null } }));
  h.setCommand(V2_API);
  const { itemId } = await generateL0176();
  const item = await doc(`users/alice/items/${itemId}`);
  assert.equal(item.generationStatus, "ready");
  assert.equal(item.generationValidation?.kind, "model");
});
