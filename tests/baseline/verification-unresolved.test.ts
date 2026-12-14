// Owner decision 2026-12-14 (graffiticode-app#197 review): a generation whose
// last check still has a blocking error after repair fails, whichever way it
// was checked: GET /data, or its model (GET /model) when the api won't run it
// without a connection. The item is never ready with errors, and no
// connection-write effect is queued for it. Warnings and notes never block.
//
// Each program carries a `variant` tag, so the fake api answers by what it was
// asked to check, not by the order it was asked in. Repair turns are told
// apart by the marker every blocking diagnostic here carries.
//
//   Failed repair       /data, and the model: failed, nothing queued.
//   Successful repair   /data, and the model: ready.
//   Non-blocking        a warning or a note alone, on either path: ready, no repair.
//   Switching paths     /data → model and model → /data, during repair: the
//                       last check decides, and the record says which it was.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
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
  // The outbox's write, when a generation completes: refused no-effects, then
  // the compile through the connection.
  h.setCommand(({ method }) => (method === "POST"
    ? { status: 409, body: { status: "error", error: { code: 409, message: "command refused", reason: "no-effects", category: "malformed" }, data: null } }
    : { status: 404, body: { status: "error", error: { message: "no command" } } }));
});
afterEach(() => config.setCoreConfig(null));

const alice = { token: userToken("alice") };
const PROMPT = "One Learnosity multiple-choice item: What is 2 + 2? Options 3, 4, 5; correct answer 4.";
const MARK = "REPAIRMARK";
const program = (variant: string, save: boolean) =>
  `set-var "variant" "${variant}"\nset-var "lrn-id" get-val-public "itemId"\n${save ? "save-to-itembank " : ""}items [item [questions [mcq []] {}]] {}..`;
const fenced = (src: string) => "```\n" + src + "\n```";

// The first answer is `first`; a repair turn (one that quotes a diagnostic
// here) gets `repaired`.
const llm = (first: string, repaired: string) => h.setLlm(req => fenced(JSON.stringify(req.messages).includes(MARK) ? repaired : first));
const repairCalls = () => h.llmRequests.filter(r => JSON.stringify(r.messages).includes(MARK)).length;

const VARIANTS = ["bad", "still-bad", "good", "warned", "save-bad", "save-still-bad", "save-good", "save-warned", "unused"];
// The variant of the head task `id` names, from the task the console posted.
const variantOf = (id: string): string | null => {
  const head = id.split("+")[0];
  for (const c of h.calls) {
    if (c.method !== "POST" || c.path !== "/task") continue;
    const task = (c.body as any)?.task;
    if (createHash("sha256").update(JSON.stringify(task)).digest("hex").slice(0, 20) !== head) continue;
    const text = JSON.stringify(task);
    return VARIANTS.find(v => text.includes(`"${v}"`)) ?? null;
  }
  return null;
};

const BLOCKING = { message: `mcq needs options ${MARK}`, from: 60, to: 63 };
const WARNING = { message: "options are short", from: 60, to: 63, severity: "warning" };
const NOTE = { message: "consider a stimulus", from: 60, to: 63, severity: "info" };
const CONNECTION_REQUIRED = {
  status: 200,
  body: { status: "success", data: { errors: [{ message: "Error: this chain writes through a connection; select one", from: -1, to: -1, code: "connection-required", category: "malformed", reason: "connection-required", recovery: { action: "none", operation: null } }] } },
};

// GET /data by variant: a save is refused connection-required (the bridge);
// otherwise data, with the variant's diagnostics.
const dataBy = (diagnostics: Record<string, unknown[]>) => h.setData(({ id }) => {
  const variant = variantOf(id) ?? "";
  if (variant.startsWith("save")) return CONNECTION_REQUIRED;
  return { status: 200, body: { status: "success", data: { data: { compiled: true }, errors: diagnostics[variant] ?? [] } } };
});
// GET /model by variant: a well-formed model, unless the variant's
// diagnostics include a blocking one (then the model is null, as the api's).
const modelBy = (diagnostics: Record<string, unknown[]>) => h.setModel(({ id, stage }) => {
  const errors = diagnostics[variantOf(id) ?? ""] ?? [];
  const blocks = errors.some((d: any) => d.severity !== "warning" && d.severity !== "info");
  const digest = `digest-${stage}`;
  return {
    status: 200,
    body: { status: "success", data: {
      available: true, lang: "L0176", taskId: id, stage, stageCount: id.split("+").length,
      kind: blocks ? null : "plan", revision: "rev-1", digest: blocks ? null : digest,
      model: blocks ? null : { lang: "0176", kind: "plan", digest, program: { root: "save" } }, errors,
    } },
  };
});

const posts = () => h.calls.filter(c => c.method === "POST" && c.path === "/command");
const compiles = () => h.calls.filter(c => c.method === "POST" && c.path === "/compile");
const modelReads = () => h.calls.filter(c => c.method === "GET" && c.path.startsWith("/model"));
const doc = async (p: string) => (await h.db.doc(p).get()).data();

async function generateL0176() {
  const g = ok(await generate(h, alice, { lang: "0176", prompt: PROMPT, modification: PROMPT })).startCodeGeneration;
  const { generationId } = h.jobPayloads.at(-1);
  const item = await doc(`users/alice/items/${g.itemId}`);
  return { item, effect: await doc(`effects/${generationId}:connection_write`) };
}

const failedWithNothingQueued = ({ item, effect }: { item: any; effect: any }) => {
  assert.equal(item.generationStatus, "failed");
  assert.equal(item.generationFailure?.retryable, false);
  assert.match(String(item.generationError), /mcq needs options/);
  assert.equal(item.generationValidation, undefined);
  assert.equal(effect, undefined, "a connection write was queued");
  assert.equal(posts().length, 0);
  assert.equal(compiles().length, 0);
};

// Failed repair.

test("/data: a blocking error that survives repair fails the generation, with no write queued", async () => {
  llm(program("bad", false), program("still-bad", false));
  dataBy({ bad: [BLOCKING], "still-bad": [BLOCKING] });
  const run = await generateL0176();
  assert.ok(repairCalls() > 0, "repair was not attempted");
  failedWithNothingQueued(run);
  assert.equal(modelReads().length, 0);
});

test("model: a blocking error that survives repair fails the generation, with no write queued", async () => {
  llm(program("save-bad", true), program("save-still-bad", true));
  dataBy({});
  modelBy({ "save-bad": [BLOCKING], "save-still-bad": [BLOCKING] });
  const run = await generateL0176();
  assert.ok(repairCalls() > 0, "repair was not attempted");
  failedWithNothingQueued(run);
});

// Successful repair.

test("/data: a blocking error that repair fixes ends ready, verified by /data", async () => {
  llm(program("bad", false), program("good", false));
  dataBy({ bad: [BLOCKING] });
  const { item, effect } = await generateL0176();
  assert.ok(repairCalls() > 0);
  assert.equal(item.generationStatus, "ready");
  assert.equal(item.generationValidation, undefined);
  assert.equal(effect?.kind, "connection_write");
  assert.equal(modelReads().length, 0);
});

test("model: a blocking error that repair fixes ends ready, recorded as model validation", async () => {
  llm(program("save-bad", true), program("save-good", true));
  dataBy({});
  modelBy({ "save-bad": [BLOCKING] });
  const { item, effect } = await generateL0176();
  assert.ok(repairCalls() > 0);
  assert.equal(item.generationStatus, "ready");
  assert.equal(item.generationValidation?.kind, "model");
  assert.equal(item.generationValidation?.executed, false);
  assert.equal(effect?.kind, "connection_write");
});

// Warnings and notes don't block.

test("/data: a warning and a note alone are not blocking: ready, no repair", async () => {
  llm(program("warned", false), program("unused", false));
  dataBy({ warned: [WARNING, NOTE] });
  const { item } = await generateL0176();
  assert.equal(repairCalls(), 0);
  assert.equal(item.generationStatus, "ready");
});

test("model: a warning and a note alone are not blocking: ready, no repair", async () => {
  llm(program("save-warned", true), program("unused", true));
  dataBy({});
  modelBy({ "save-warned": [WARNING, NOTE] });
  const { item } = await generateL0176();
  assert.equal(repairCalls(), 0);
  assert.equal(item.generationStatus, "ready");
  assert.equal(item.generationValidation?.kind, "model");
});

// Switching verification paths during repair: the last check decides.

test("switching /data → model: repair adds a save whose model is clean: ready, recorded as model validation", async () => {
  llm(program("bad", false), program("save-good", true));
  dataBy({ bad: [BLOCKING] });
  modelBy({});
  const { item } = await generateL0176();
  assert.ok(repairCalls() > 0);
  assert.equal(item.generationStatus, "ready");
  assert.equal(item.generationValidation?.kind, "model");
  assert.ok(modelReads().length > 0);
});

test("switching model → /data: repair drops the save and /data is clean: ready, not recorded as model validation", async () => {
  llm(program("save-bad", true), program("good", false));
  dataBy({});
  modelBy({ "save-bad": [BLOCKING] });
  const { item } = await generateL0176();
  assert.ok(repairCalls() > 0);
  assert.equal(item.generationStatus, "ready");
  assert.equal(item.generationValidation, undefined);
});

test("switching /data → model: repair adds a save whose model still blocks: failed, nothing queued", async () => {
  llm(program("bad", false), program("save-bad", true));
  dataBy({ bad: [BLOCKING] });
  modelBy({ "save-bad": [BLOCKING] });
  const run = await generateL0176();
  assert.ok(repairCalls() > 0);
  failedWithNothingQueued(run);
  assert.ok(modelReads().length > 0);
});

test("switching model → /data: repair drops the save but /data still blocks: failed, nothing queued", async () => {
  llm(program("save-bad", true), program("bad", false));
  dataBy({ bad: [BLOCKING] });
  modelBy({ "save-bad": [BLOCKING] });
  failedWithNothingQueued(await generateL0176());
});
