// Error handling step 4b: a failed write keeps its command's recorded outcome
// (Policy's status, as the api reports it) beside its reason and recovery, and
// that outcome, not the message's wording, tells a partial save from one still
// running. Through both writers (POST /command, and a compile the api bridged
// to a command), stored on lastWrite, and read the same through GraphQL and
// OpenAPI. A record without a valid outcome is read as before, from its message.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness } from "./harness";
import { createItem, ok } from "./helpers";

let h: Harness;
let app: any;
let spec: any;
let ajv: any;
let deref: any;
before(async () => {
  h = await start();
  process.env.GRAFFITICODE_CONSOLE_URL = `${h.consoleOrigin}/api`;
  process.env.OPENAPI_PUBLIC_URL = "https://openapi.test/v1";
  app = (await import("../../packages/openapi-server/src/app.ts")).createApp();
  spec = (await import("../../packages/openapi-server/src/spec.ts")).loadSpec();
  const v = await import("../../packages/openapi-server/src/validate.ts");
  ajv = v.createAjv();
  deref = v.deref;
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
});

const alice = { token: userToken("alice") };
const WRITE = "lastWrite { taskId connectionId status message confirmed checkable reason recovery { action operation } outcome }";
const readItem = async (id: string) => ok(await h.gql(`query($id:String!){ item(id:$id){ id ${WRITE} } }`, { id }, alice)).item;
const stored = async (itemId: string) => (await h.db.doc(`users/alice/items/${itemId}`).get()).data();

// GET /v1/items/{id}, checked against the documented schema.
async function openapiWrite(id: string) {
  const res = await app.request(`http://x/v1/items/${id}`, { headers: { Authorization: `Bearer ${userToken("alice")}` } });
  assert.equal(res.status, 200, await res.clone().text());
  const op = Object.values<any>(spec.paths).flatMap((i: any) => Object.values<any>(i)).find((o: any) => o?.operationId === "get_item");
  const schema = deref(spec, deref(spec, op.responses["200"]).content["application/json"].schema);
  const body = await res.json();
  const validate = ajv.compile(schema);
  assert.ok(validate(body), JSON.stringify(validate.errors));
  return body.last_write;
}

// GraphQL's ItemWrite and OpenAPI's last_write say the same.
async function bothSay(id: string) {
  const g = (await readItem(id)).lastWrite;
  const o = await openapiWrite(id);
  assert.deepEqual(
    { status: o.status, message: o.message, checkable: o.checkable, reason: o.reason, recovery: o.recovery, outcome: o.outcome },
    { status: g.status, message: g.message, checkable: g.checkable, reason: g.reason, recovery: g.recovery, outcome: g.outcome },
  );
  return g;
}

// A command answer, as the api answers POST /command.
const commandAnswer = (data: Record<string, unknown>) => () => ({ status: 200, body: { status: "success", data: { commandId: "c:1", statusUrl: "/command/c%3A1", result: "none", ...data } } });
// A chain the api says isn't a POST /command, so the save compiles through the
// connection; the api bridged that compile to a command (its envelope names it).
const notACommand = () => ({ status: 400, body: { status: "error", error: { code: 400, message: "no effects", reason: "no-effects" }, data: null } });
const bridged = (outcome: unknown, message: string) => () => ({
  status: 200,
  body: { status: "success", data: {
    errors: [{ message, from: -1, to: -1, code: "command-not-completed", reason: "command-not-completed", category: "conflict", recovery: { action: "read-existing", operation: "write" } }],
    effects: [],
    command: { commandId: "c:2", outcome, statusUrl: "/command/c%3A2" },
  } },
});

test("POST /command: a partial command's outcome is recorded and decides: checkable", async () => {
  h.setCommand(commandAnswer({
    outcome: "partial",
    failure: { version: 1, reason: "stage-failed", category: "unavailable", message: "x", recovery: { action: "read-existing", operation: "write" }, stage: "s1", phase: "start" },
  }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = await bothSay(item.id);
  assert.deepEqual([write.status, write.outcome, write.checkable, write.recovery?.action], ["failed", "partial", true, "read-existing"]);
  assert.equal((await stored(item.id)).lastWrite.outcome, "partial");
});

test("bridged compile: a partial save whose message doesn't say so is partial by its outcome", async () => {
  h.setCommand(notACommand);
  h.setCompile(bridged("partial", "Error: the save stopped part way"));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = await bothSay(item.id);
  assert.doesNotMatch(write.message, /partial/);
  assert.deepEqual([write.outcome, write.checkable], ["partial", true]);
  const { describeWriteProblem } = await import("@graffiticode-app/core/lib/write-errors");
  assert.match(describeWriteProblem(await (await stored(item.id)).lastWrite, "Graffiticode")!.text, /Only part of this save/);
});

test("bridged compile: a pending save whose message says partial is pending by its outcome", async () => {
  h.setCommand(notACommand);
  h.setCompile(bridged("pending", "Error: the command is pending (it may end partial)"));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = await bothSay(item.id);
  assert.match(write.message, /partial/);
  assert.deepEqual([write.outcome, write.checkable], ["pending", false]);
  const { describeWriteProblem } = await import("@graffiticode-app/core/lib/write-errors");
  assert.match(describeWriteProblem((await stored(item.id)).lastWrite, "Graffiticode")!.text, /hasn't finished yet/);
});

test("an outcome not of the set is no outcome: the record is read from its message, as before", async () => {
  const MARKER = "SENTINEL-4b-outcome";
  h.setCommand(notACommand);
  h.setCompile(bridged(`exploded ${MARKER}`, "Error: the command is partial"));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = await bothSay(item.id);
  assert.equal(write.outcome, null);
  // As before 4b: a read-existing record whose message names partial is checkable.
  assert.equal(write.checkable, true);
  const doc = (await stored(item.id)).lastWrite;
  assert.ok(!("outcome" in doc), JSON.stringify(doc));
  assert.ok(!JSON.stringify(doc).includes(MARKER));
});

test("a legacy compile names no command: no outcome, explained from its message as before", async () => {
  h.setCommand(notACommand);
  h.setCompile(() => ({ status: 200, body: { status: "error", errors: [
    { message: "Error: stage s1's compiler didn't answer, so what it did through the connection is uncertain", from: -1, to: -1, code: "compile-response-lost", reason: "compile-response-lost", category: "unavailable", recovery: { action: "reconcile", operation: null } },
  ] } }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = await bothSay(item.id);
  assert.deepEqual([write.outcome, write.checkable, write.recovery?.action], [null, true, "reconcile"]);
});

test("an older record without an outcome reads as it did; a stored invalid outcome is ignored", async () => {
  const item = await createItem(h, alice, { lang: "0176" });
  await h.db.doc(`users/alice/items/${item.id}`).update({ lastWrite: { taskId: item.taskId, connectionId: "conn-1", status: "failed", message: "Error: the command is partial", idempotencyKey: "k1", at: Date.now() } });
  let write = await bothSay(item.id);
  assert.deepEqual([write.outcome, write.checkable], [null, true]);
  await h.db.doc(`users/alice/items/${item.id}`).update({ "lastWrite.outcome": { not: "a string" } });
  write = await bothSay(item.id);
  assert.deepEqual([write.outcome, write.checkable], [null, true]);
});

test("reconciliation checks by the outcome, and a confirmed save drops it with the failure", async () => {
  h.setCommand(notACommand);
  h.setCompile(bridged("uncertain", "Error: the save's answer was lost"));
  const item = await createItem(h, alice, { lang: "0176" });
  const before = await bothSay(item.id);
  assert.deepEqual([before.outcome, before.checkable], ["uncertain", true]);
  h.setReconcile(() => ({ status: 200, body: { status: "success", data: { operations: [{ verdict: "applied", final: true }] } } }));
  const confirmed = ok(await h.gql(`mutation($id:String!){ reconcileItemWrite(id:$id){ ${WRITE} } }`, { id: item.id }, alice)).reconcileItemWrite.lastWrite;
  assert.deepEqual([confirmed.status, confirmed.confirmed, confirmed.outcome], ["ok", true, null]);
  const doc = (await stored(item.id)).lastWrite;
  assert.ok(!("outcome" in doc), JSON.stringify(doc));
});

test("a pending outcome is never checkable, whatever its recovery or message", async () => {
  const item = await createItem(h, alice, { lang: "0176" });
  await h.db.doc(`users/alice/items/${item.id}`).update({ lastWrite: {
    taskId: item.taskId, connectionId: "conn-1", status: "failed", message: "Error: the command is uncertain and partial",
    idempotencyKey: "k1", at: Date.now(), recovery: { action: "reconcile", operation: "write" }, outcome: "pending",
  } });
  const write = await bothSay(item.id);
  assert.deepEqual([write.outcome, write.checkable], ["pending", false]);
});

// Review of #169: the console's own queries ask for the outcome, and what the
// UI shows (ItemConnection: describeWriteProblem's text; the check button,
// from checkable) follows it.
test("the console's lastWrite selection asks for outcome; the UI's explanation and check follow it", async () => {
  const { LAST_WRITE_SELECTION } = await import("../../packages/console/src/utils/swr/fetchers.ts");
  assert.match(LAST_WRITE_SELECTION, /\boutcome\b/);
  h.setCommand(notACommand);
  h.setCompile(bridged("partial", "Error: the save stopped part way"));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = ok(await h.gql(`query($id:String!){ item(id:$id){ ${LAST_WRITE_SELECTION} } }`, { id: item.id }, alice)).item.lastWrite;
  assert.equal(write.outcome, "partial");
  assert.doesNotMatch(write.message, /partial/);
  const { describeWriteProblem } = await import("@graffiticode-app/core/lib/write-errors");
  assert.match(describeWriteProblem(write, "Graffiticode")!.text, /Only part of this save/);
  assert.equal(write.checkable, true, "the check button shows");
});

// Review of #169, round 2: the owner's probe. A command that ended failed,
// answered with a failure whose recovery says retry-same-key (or reconcile),
// through storage and the console's own selection: the UI offers no Retry
// with the spent key, and never calls it uncertain.
test("a failed command, whatever its failure's recovery, is never offered a same-key Retry nor shown uncertain", async () => {
  const { LAST_WRITE_SELECTION } = await import("../../packages/console/src/utils/swr/fetchers.ts");
  const { describeWriteProblem, canRetryWrite } = await import("@graffiticode-app/core/lib/write-errors");
  for (const action of ["retry-same-key", "reconcile"]) {
    await h.resetFirestore();
    h.enablePolicy();
    h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
    h.setCommand(commandAnswer({
      outcome: "failed",
      failure: { version: 1, reason: "policy-unavailable", category: "unavailable", message: "x", recovery: { action, operation: "write" }, stage: "s0", phase: "admission" },
    }));
    const item = await createItem(h, alice, { lang: "0176" });
    const write = ok(await h.gql(`query($id:String!){ item(id:$id){ ${LAST_WRITE_SELECTION} } }`, { id: item.id }, alice)).item.lastWrite;
    assert.deepEqual([write.status, write.outcome, write.recovery?.action, write.checkable], ["failed", "failed", action, false], action);
    const problem = describeWriteProblem(write, "Graffiticode")!;
    assert.equal(problem.retryable, false, action);
    assert.doesNotMatch(problem.text, /uncertain|Only part of this save|hasn't finished yet/, action);
    assert.equal(canRetryWrite(problem, write, write.connectionId), false, `${action}: no Retry through the same connection`);
  }
});

// Public contract (owner decision 2026-12-14, graffiticode-app#198): `none`
// means no external write occurred, while the preview compiled through the
// connection and succeeded. GraphQL and OpenAPI say the same, it conforms to
// the documented schema, which documents it, and it is not a failure.
test("no effects: status none, the same through GraphQL and OpenAPI, documented and not a failure", async () => {
  h.setCommand(notACommand);
  h.setCompile(() => ({ status: 200, body: { status: "success", data: { items: [] } } }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = await bothSay(item.id);
  assert.deepEqual(
    { status: write.status, message: write.message, checkable: write.checkable, reason: write.reason, recovery: write.recovery, outcome: write.outcome },
    { status: "none", message: null, checkable: false, reason: null, recovery: null, outcome: null },
  );
  const o = await openapiWrite(item.id);
  assert.equal(o.status, "none");
  assert.equal(o.connection_id, "conn-1");
  // The preview compiled through the connection: one compile, with the write's key.
  const compiled = h.calls.filter(c => c.method === "POST" && c.path === "/compile");
  assert.equal(compiled.length, 1);
  assert.equal((compiled[0].body as any).connectionId, "conn-1");
  // No banner, no retry: nothing failed.
  const { describeWriteProblem } = await import("@graffiticode-app/core/lib/write-errors");
  assert.equal(describeWriteProblem((await stored(item.id)).lastWrite, "Graffiticode"), null);
  // The documented contract names it, and says what it means.
  assert.equal(spec.components.schemas.Item.properties.last_write.$ref, "#/components/schemas/LastWrite");
  const statusSchema = spec.components.schemas.LastWrite.properties.status;
  assert.ok(statusSchema.enum.includes("none"));
  assert.match(statusSchema.description, /`none`: no external write occurred/);
  assert.match(statusSchema.description, /preview compiled\s+through the connection and succeeded/);
  // Review of #198 (round 2): failed is an unsuccessful attempt, which may
  // have written part or all of the version; it never implies no write.
  assert.match(statusSchema.description, /`failed`: the attempt didn't succeed/);
  assert.match(statusSchema.description, /may still have written part\s+or all/);
  assert.match(statusSchema.description, /needs inspecting/);
  assert.doesNotMatch(statusSchema.description, /`failed`: it wasn't/);
});

test("a no-effects preview that failed to compile is failed, never none", async () => {
  h.setCommand(notACommand);
  h.setCompile(() => ({ status: 200, body: { status: "success", data: { errors: [{ message: "Error: compile failed", from: -1, to: -1 }] } } }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = await bothSay(item.id);
  assert.equal(write.status, "failed");
});
