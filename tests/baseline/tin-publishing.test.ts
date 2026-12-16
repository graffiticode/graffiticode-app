// Tin (no paid subscription) at the connection boundary, against a fake
// gateway (/compile, /publications, /task) and a fake Policy. A Tin account
// may rename, mark and publish — publishing, Retry and Republish write the
// SAVED version through its connection — but a content change is refused
// with plan_free before anything is written outside the console. The compile
// proxy drops a Tin caller's connection fields and keeps everything else.
//
// These are fakes: no provider (Learnosity) write is exercised here, and
// publishing through a real provider remains unverified.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { start, userToken, type Harness } from "./harness";
import { createItem, errorOf, ok } from "./helpers";

let h: Harness;
let enforcement: string | undefined;
before(async () => { h = await start(); enforcement = process.env.FREE_PLAN_ENFORCEMENT; });
after(async () => {
  if (enforcement === undefined) delete process.env.FREE_PLAN_ENFORCEMENT; else process.env.FREE_PLAN_ENFORCEMENT = enforcement;
  await h?.stop();
});
beforeEach(async () => {
  await h.resetFirestore();
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
  process.env.FREE_PLAN_ENFORCEMENT = "on";
});
afterEach(() => { h.setCompile(() => ({ status: 200, body: { status: "success", data: {} } })); });

const alice = { token: userToken("alice") };
const saveKey = (itemId: string, taskId: string, connectionId = "conn-1") =>
  `save:${createHash("sha256").update(`${itemId}|${taskId}|${connectionId}`).digest("hex")}`;
const uncertain = () => ({ status: 200, body: { status: "error", errors: [{ message: "the save is uncertain", code: "uncertain" }] } });

// The stored decision, as the console's resolver writes it.
const setAccess = (uid: string, tier: "paid" | "free") => h.db.doc(`users/${uid}`).set({
  subscription: {
    access: tier === "paid"
      ? { tier, reason: "subscription", until: new Date(Date.now() + 30 * 86400e3).toISOString(), verifiedAt: new Date().toISOString(), subscriptionId: "sub_test" }
      : { tier, reason: "canceled", until: null, verifiedAt: new Date().toISOString(), subscriptionId: null },
  },
}, { merge: true });

// Every request that leaves the console for the gateway or Policy and could
// write (token verification with the auth service is neither).
const WRITE_ROUTES = /^\/(compile|publications|task|command|v1\/)/;
const writesSince = (n: number) => h.calls.slice(n).filter(c => c.method !== "GET" && WRITE_ROUTES.test(c.path));
const compilesSince = (n: number) => writesSince(n).filter(c => c.path === "/compile").map(c => c.body);
const publicationCalls = (n: number) => writesSince(n).filter(c => c.path.startsWith("/publications"));
const stored = async (id: string) => (await h.db.doc(`users/alice/items/${id}`).get()).data();

const UPDATE = `mutation($id:String!,$name:String,$mark:Int,$isPublic:Boolean,$taskId:String,$help:String){
  updateItem(id:$id, name:$name, mark:$mark, isPublic:$isPublic, taskId:$taskId, help:$help){ id name mark isPublic taskId publicationId publishedTaskId } }`;
const update = (vars: Record<string, unknown>) => h.gql(UPDATE, vars, alice);

// A connectable (L0176) item made while the account was paid; its save wrote
// through conn-1.
async function paidItem() {
  await setAccess("alice", "paid");
  return createItem(h, alice, { lang: "0176" });
}

test("Tin: rename and mark save; publishing writes the saved version and makes its publication", async () => {
  const item = await paidItem();
  await setAccess("alice", "free");
  const n = h.calls.length;

  assert.equal(ok(await update({ id: item.id, name: "Renamed" })).updateItem.name, "Renamed");
  assert.equal(ok(await update({ id: item.id, mark: 3 })).updateItem.mark, 3);
  assert.deepEqual(writesSince(n), [], "rename and mark write nothing outside the console");

  const published = ok(await update({ id: item.id, isPublic: true })).updateItem;
  assert.equal(published.isPublic, true);
  assert.equal(published.taskId, item.taskId, "publishing does not change the saved version");
  assert.equal(published.publishedTaskId, item.taskId);
  assert.ok(published.publicationId);
  assert.deepEqual(compilesSince(n), [{ id: item.taskId, data: {}, connectionId: "conn-1", idempotencyKey: saveKey(item.id, item.taskId) }],
    "the only connection write replays the saved version's own key");
  const created = publicationCalls(n);
  assert.deepEqual(created.map(c => [c.method, c.path, c.body]), [["POST", "/publications", { id: item.taskId, connectionId: "conn-1" }]]);

  const n2 = h.calls.length;
  const unpublished = ok(await update({ id: item.id, isPublic: false })).updateItem;
  assert.equal(unpublished.isPublic, false);
  assert.deepEqual(publicationCalls(n2).map(c => [c.method, c.path]), [["DELETE", `/publications/${published.publicationId}`]]);
  assert.deepEqual(compilesSince(n2), []);
  const s = await stored(item.id);
  assert.deepEqual([s.name, s.mark, s.isPublic, s.taskId], ["Renamed", 3, false, item.taskId]);
});

test("Tin: Retry writes the saved version again under the same key", async () => {
  h.setCompile(uncertain);
  const item = await paidItem();
  assert.equal(item.lastWrite.status, "failed");
  await setAccess("alice", "free");
  h.setCompile(() => ({ status: 200, body: { status: "success", data: {} } }));
  const n = h.calls.length;

  const retried = ok(await h.gql(`mutation($id:String!){ retryItemWrite(id:$id){ taskId lastWrite { taskId status } } }`, { id: item.id }, alice)).retryItemWrite;
  assert.deepEqual(compilesSince(n), [{ id: item.taskId, data: {}, connectionId: "conn-1", idempotencyKey: saveKey(item.id, item.taskId) }]);
  assert.equal(retried.taskId, item.taskId);
  assert.deepEqual([retried.lastWrite.taskId, retried.lastWrite.status], [item.taskId, "ok"]);
});

test("Tin: Republish moves the publication to the saved version", async () => {
  const item = await paidItem();
  const v1 = ok(await update({ id: item.id, isPublic: true })).updateItem;
  const v2 = h.addTask({ lang: "0176", code: { root: "v2" } });
  ok(await update({ id: item.id, taskId: v2 }));
  assert.equal((await stored(item.id)).publishedTaskId, item.taskId, "still showing v1 after the edit");
  await setAccess("alice", "free");
  const n = h.calls.length;

  const r = ok(await h.gql(`mutation($id:String!){ republishItem(id:$id){ taskId publicationId publishedTaskId } }`, { id: item.id }, alice)).republishItem;
  assert.equal(r.taskId, v2);
  assert.equal(r.publishedTaskId, v2);
  assert.notEqual(r.publicationId, v1.publicationId);
  assert.deepEqual(compilesSince(n).map(b => [b.id, b.connectionId, b.idempotencyKey]), [[v2, "conn-1", saveKey(item.id, v2)]],
    "only the saved version, under its own save key");
  assert.deepEqual(publicationCalls(n).map(c => [c.method, c.path, c.body?.id ?? null]),
    [["POST", "/publications", v2], ["DELETE", `/publications/${v1.publicationId}`, null]]);
});

// A content change on Tin, alone or with a publish, is refused before any
// external write: no connection write, no publication, no public task post.
for (const [label, patch] of [
  ["a new taskId", (v2: string) => ({ taskId: v2 })],
  ["new help", () => ({ help: JSON.stringify([{ role: "user", content: "edit" }]) })],
  ["a new taskId with publish", (v2: string) => ({ taskId: v2, isPublic: true })],
  ["new help with publish", () => ({ help: JSON.stringify([{ role: "user", content: "edit" }]), isPublic: true })],
] as const) {
  test(`Tin: ${label} is refused with plan_free before any external write`, async () => {
    const item = await paidItem();
    const v2 = h.addTask({ lang: "0176", code: { root: "v2" } });
    await setAccess("alice", "free");
    const before = await stored(item.id);
    const n = h.calls.length;

    const err = errorOf(await update({ id: item.id, ...patch(v2) }));
    assert.equal(err.extensions?.code, "plan_free");
    assert.deepEqual(writesSince(n), [], "nothing reached the gateway or Policy");
    const after = await stored(item.id);
    assert.deepEqual([after.taskId, after.help, after.isPublic, after.publicationId ?? null],
      [before.taskId, before.help, before.isPublic, before.publicationId ?? null]);
  });
}

test("paid control: the same publish-with-edit writes through and publishes the new version", async () => {
  const item = await paidItem();
  const v2 = h.addTask({ lang: "0176", code: { root: "v2" } });
  const n = h.calls.length;
  const r = ok(await update({ id: item.id, taskId: v2, isPublic: true })).updateItem;
  assert.equal(r.publishedTaskId, v2);
  assert.ok(compilesSince(n).some(b => b.id === v2 && b.connectionId === "conn-1"), "the paid edit is written through");
  assert.deepEqual(publicationCalls(n).map(c => c.body?.id), [v2]);
});

test("enforcement off: a Tin account's content edit is not refused", async () => {
  const item = await paidItem();
  const v2 = h.addTask({ lang: "0176", code: { root: "v2" } });
  await setAccess("alice", "free");
  delete process.env.FREE_PLAN_ENFORCEMENT;
  assert.equal(ok(await update({ id: item.id, taskId: v2 })).updateItem.taskId, v2);
});

// The console's compile proxy (/api/compile): previews and forms compile for
// everyone; only a paid caller's compile keeps its connection.
async function proxyCompile(uid: string, body: Record<string, unknown>) {
  const { default: handler } = await import("../../packages/console/src/pages/api/compile");
  let status = 0, json: any = null;
  const res: any = {
    setHeader() {}, end() { return res; },
    status(s: number) { status = s; return res; },
    json(b: unknown) { json = b; return res; },
  };
  await handler({ method: "POST", headers: { authorization: userToken(uid) }, body } as any, res);
  return { status, json };
}

const PREVIEW = () => ({ id: "task-1", data: { answers: { A1: "Item", B2: 1300 } }, item: { id: "it-1" }, connectionId: "conn-1", idempotencyKey: "save:abc" });
const forwarded = (n: number) => { const c = compilesSince(n); assert.equal(c.length, 1); return c[0]; };

test("compile proxy: Tin loses the connection fields; the preview's data is forwarded intact", async () => {
  await setAccess("alice", "free");
  h.setCompile(() => ({ status: 200, body: { status: "success", data: { total: 1700 } } }));
  const n = h.calls.length;
  const r = await proxyCompile("alice", PREVIEW());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { status: "success", data: { total: 1700 } }, "the compile result comes back unchanged");
  assert.deepEqual(forwarded(n), { id: "task-1", data: { answers: { A1: "Item", B2: 1300 } }, item: { id: "it-1" } });
});

test("compile proxy: a paid caller keeps the connection fields", async () => {
  await setAccess("alice", "paid");
  const n = h.calls.length;
  assert.equal((await proxyCompile("alice", PREVIEW())).status, 200);
  assert.deepEqual(forwarded(n), PREVIEW());
});

test("compile proxy: with enforcement off, a Tin caller keeps the connection fields", async () => {
  await setAccess("alice", "free");
  delete process.env.FREE_PLAN_ENFORCEMENT;
  const n = h.calls.length;
  assert.equal((await proxyCompile("alice", PREVIEW())).status, 200);
  assert.deepEqual(forwarded(n), PREVIEW());
});
