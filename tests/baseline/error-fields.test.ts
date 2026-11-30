// Error handling proposal, step 3a: the structured fields the api now reports
// (reason, recovery) recorded on new failed writes and read through GraphQL,
// the structured generation failure beside generationError, a diagnostic's
// own fields on CodeError, and a core error's extensions through the real
// console schema (also console src/lib/core-error-extensions.test.ts). Every
// existing field keeps its value and type, and older records stay readable.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness } from "./harness";
import { createItem, errorOf, ok, PROMPT } from "./helpers";

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
});

const alice = { token: userToken("alice") };
const WRITE = "lastWrite { taskId connectionId status message confirmed checkable reason recovery { action operation } }";
const readItem = async (id: string) => ok(await h.gql(`query($id:String!){ item(id:$id){ id generationError generationFailure { code retryable message recovery { action operation } } ${WRITE} } }`, { id }, alice)).item;
const stored = async (itemId: string) => (await h.db.doc(`users/alice/items/${itemId}`).get()).data();

// A command answer, as the api answers POST /command (2b/2f).
const commandAnswer = (data: Record<string, unknown>) => () => ({ status: 200, body: { status: "success", data: { commandId: "c:1", statusUrl: "/command/c%3A1", result: "none", ...data } } });

test("a refused command records the api's reason and recovery, with its message unchanged", async () => {
  h.setCommand(() => ({
    status: 403,
    body: { status: "error", error: { code: 403, message: "command refused", reason: "not-granted", category: "permission", version: 1, recovery: { action: "change-connection", operation: null } }, data: null },
  }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = (await readItem(item.id)).lastWrite;
  assert.equal(write.status, "failed");
  assert.equal(write.message, "Error: permission denied (not-granted)", "the message is what it always was");
  assert.equal(write.reason, "not-granted");
  assert.deepEqual(write.recovery, { action: "change-connection", operation: null });
  const doc = (await stored(item.id)).lastWrite;
  assert.deepEqual([doc.reason, doc.recovery], ["not-granted", { action: "change-connection", operation: null }]);
});

test("a command that ended uncertain records its failure's reason and recovery (reconcile)", async () => {
  h.setCommand(commandAnswer({
    outcome: "uncertain",
    failure: { version: 1, reason: "compile-response-lost", category: "unavailable", message: "x", recovery: { action: "reconcile", operation: "write" }, stage: "s0", phase: "start" },
  }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = (await readItem(item.id)).lastWrite;
  assert.equal(write.status, "failed");
  assert.match(write.message, /the command is uncertain/);
  assert.equal(write.reason, "compile-response-lost");
  assert.deepEqual(write.recovery, { action: "reconcile", operation: "write" });
});

test("a legacy compile's first diagnostic with a reason gives the write's reason and recovery", async () => {
  h.setCompile(() => ({ status: 200, body: { status: "error", errors: [
    { message: "a plain error" },
    { message: "Error: permission denied (connection-disabled)", from: -1, to: -1, code: "connection-disabled", category: "permission", reason: "connection-disabled", recovery: { action: "change-connection", operation: null } },
  ] } }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = (await readItem(item.id)).lastWrite;
  assert.equal(write.reason, "connection-disabled");
  assert.deepEqual(write.recovery, { action: "change-connection", operation: null });
});

// Review of #147: a save a check confirms is a success, and carries none of
// its failure's guidance, stored or projected.
test("a save confirmed by reconciliation drops its failure's reason and recovery", async () => {
  h.setCommand(commandAnswer({
    outcome: "uncertain",
    failure: { version: 1, reason: "compile-response-lost", category: "unavailable", message: "x", recovery: { action: "reconcile", operation: "write" }, stage: "s0", phase: "start" },
  }));
  const item = await createItem(h, alice, { lang: "0176" });
  const before = (await readItem(item.id)).lastWrite;
  assert.deepEqual([before.status, before.checkable, before.reason, before.recovery?.action], ["failed", true, "compile-response-lost", "reconcile"]);
  h.setReconcile(() => ({ status: 200, body: { status: "success", data: { operations: [{ verdict: "applied", final: true }] } } }));
  const confirmed = ok(await h.gql(`mutation($id:String!){ reconcileItemWrite(id:$id){ ${WRITE} } }`, { id: item.id }, alice)).reconcileItemWrite.lastWrite;
  assert.deepEqual([confirmed.status, confirmed.confirmed, confirmed.message], ["ok", true, null]);
  assert.equal(confirmed.reason, null);
  assert.equal(confirmed.recovery, null);
  const doc = (await stored(item.id)).lastWrite;
  assert.ok(!("reason" in doc) && !("recovery" in doc) && !("message" in doc), JSON.stringify(doc));
  // A success an older record still carries them for is projected without them.
  await h.db.doc(`users/alice/items/${item.id}`).update({ lastWrite: { ...doc, reason: "compile-response-lost", recovery: { action: "reconcile", operation: "write" } } });
  const projected = (await readItem(item.id)).lastWrite;
  assert.deepEqual([projected.status, projected.reason, projected.recovery], ["ok", null, null]);
});

test("never records a reason or recovery that isn't of its shape", async () => {
  const MARKER = "SENTINEL-3a-shape";
  h.setCommand(() => ({
    status: 403,
    body: { status: "error", error: { code: 403, message: MARKER, reason: `Not A Reason ${MARKER}`, recovery: { action: "rm -rf", operation: null } }, data: null },
  }));
  const item = await createItem(h, alice, { lang: "0176" });
  const write = (await readItem(item.id)).lastWrite;
  assert.equal(write.status, "failed");
  assert.equal(write.reason, null);
  assert.equal(write.recovery, null);
  const doc = (await stored(item.id)).lastWrite;
  assert.ok(!("reason" in doc) && !("recovery" in doc), JSON.stringify(doc));
});

test("a successful write records neither; an older failed record reads them as null", async () => {
  const item = await createItem(h, alice, { lang: "0176" });
  const ok1 = (await readItem(item.id)).lastWrite;
  assert.equal(ok1.status, "ok");
  assert.equal(ok1.reason, null);
  assert.equal(ok1.recovery, null);
  // A record from before 3a: message only.
  await h.db.doc(`users/alice/items/${item.id}`).update({ lastWrite: { taskId: item.taskId, connectionId: "conn-1", status: "failed", message: "Write failed: old", at: Date.now() } });
  const old = (await readItem(item.id)).lastWrite;
  assert.equal(old.message, "Write failed: old");
  assert.equal(old.reason, null);
  assert.equal(old.recovery, null);
});

test("an item's generationFailure is the stored structure beside generationError; older items read null", async () => {
  const item = await createItem(h, alice, { lang: "0176" });
  const ref = h.db.doc(`users/alice/items/${item.id}`);
  await ref.update({
    generationStatus: "failed",
    generationError: "Generation did not finish in time. Try again.",
    generationFailure: { code: "deadline_exceeded", retryable: true, message: "Generation did not finish in time. Try again.", recovery: { action: "none", operation: null } },
  });
  const failed = await readItem(item.id);
  assert.equal(failed.generationError, "Generation did not finish in time. Try again.", "generationError is unchanged");
  assert.deepEqual(failed.generationFailure, { code: "deadline_exceeded", retryable: true, message: "Generation did not finish in time. Try again.", recovery: { action: "none", operation: null } });
  // An item from before 3a has only generationError.
  await ref.update({ generationFailure: null });
  const old = await readItem(item.id);
  assert.equal(old.generationError, "Generation did not finish in time. Try again.");
  assert.equal(old.generationFailure, null);
  // A stored value not of its shape reads as null too.
  await ref.update({ generationFailure: { code: 7, retryable: "yes" } });
  assert.equal((await readItem(item.id)).generationFailure, null);
});

// Through the real console schema and resolver: startCodeGeneration hands a
// revision to core's startGeneration, which lets core's own error through
// unchanged. An item still generating is core's ConflictError
// (generation_in_progress), and its extensions reach the caller. (Resolvers
// that reject a request themselves still throw plain errors, as before: a
// tracked follow-up.)
test("a core error crosses the console's GraphQL boundary with its extensions", async () => {
  const item = await createItem(h, alice, { lang: "0175" });
  await h.db.doc(`users/alice/items/${item.id}`).update({ generation: { id: "g-busy", state: "running" }, generationStatus: "generating" });
  const r = await h.gql(`mutation($itemId:String,$lang:String!,$prompt:String!,$modification:String!){
    startCodeGeneration(itemId:$itemId, lang:$lang, prompt:$prompt, modification:$modification){ itemId status } }`,
  { itemId: item.id, lang: "0175", prompt: PROMPT, modification: PROMPT }, alice);
  const e = errorOf(r);
  assert.match(e.message, /This item is still generating/, "the message is what it always was");
  assert.deepEqual(e.extensions, {
    code: "conflict", version: 1, category: "conflict", recovery: { action: "read-existing", operation: null }, conflictReason: "generation_in_progress",
  });
});

test("CodeError answers its new fields without failing the query", async () => {
  const r = ok(await h.gql(`query{ parse(lang:"0176", src:"foo bar baz"){ errors { message from to code reason category severity } } }`, {}, alice));
  for (const e of r.parse.errors ?? []) {
    for (const field of ["code", "reason", "category", "severity"]) {
      assert.ok(e[field] === null || typeof e[field] === "string", `${field}: ${JSON.stringify(e)}`);
    }
  }
});
