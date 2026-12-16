// The claim gate (core/src/claims.ts claimFreePlanSession), through the console's
// GraphQL mutation, so a direct call meets the same rule as the /claim page:
//   - enforcement on: an account without paid access is refused with plan_free
//     before anything is copied, and the session stays claimable;
//   - enforcement on: a paid claim counts each newly saved item once (usage row,
//     period counter, one stripe_meter intent), and the lazy repost doesn't
//     count it again;
//   - a retry, or overlapping claims, add no item, usage or meter intent;
//   - enforcement off: the sign-in-only claim works as before, uncounted.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf, ok } from "./helpers";

let h: Harness;
let mintClaimToken: any;
let enforcement: string | undefined;
before(async () => {
  h = await start();
  enforcement = process.env.FREE_PLAN_ENFORCEMENT;
  ({ mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token"));
});
after(async () => {
  if (enforcement === undefined) delete process.env.FREE_PLAN_ENFORCEMENT; else process.env.FREE_PLAN_ENFORCEMENT = enforcement;
  await h?.stop();
});
beforeEach(async () => {
  await h.resetFirestore();
  process.env.FREE_PLAN_ENFORCEMENT = "on";
});

const ALICE = { token: userToken("alice") };

// The stored decision, as the console's resolver writes it.
const setAccess = (uid: string, tier: "paid" | "free") => h.db.doc(`users/${uid}`).set({
  uid,
  subscription: {
    access: tier === "paid"
      ? { tier, reason: "subscription", until: new Date(Date.now() + 30 * 86400e3).toISOString(), verifiedAt: new Date().toISOString(), subscriptionId: "sub_test" }
      : { tier, reason: "no_subscription", until: null, verifiedAt: new Date().toISOString(), subscriptionId: null },
  },
}, { merge: true });

const live = (ns: string) => ({ freePlan: true, sessionNamespace: ns, expiresAt: Date.now() + 3_600_000 });
const trialItem = async (id: string, ns = "ws-a") => {
  const code = { root: 1, "1": { tag: "PROG", elts: [] }, id };
  await h.db.doc(`users/${TRIAL_UID}/items/${id}`).set({
    id, name: id, lang: "0175", mark: 1, help: "[]", client: "mcp", created: 1, updated: 1,
    taskId: h.addTask({ lang: "0175", code }), code, ...live(ns),
  });
};

const claim = async (ns = "ws-a") => h.gql(`mutation($t:String!){
  claimFreePlanSession(token:$t){ transferred items { id lang } }
}`, { t: await mintClaimToken({ sessionNamespace: ns, sessionUuid: `u-${ns}` }) }, ALICE);

const docs = async (path: string) => (await h.db.collection(path).get()).docs.map((d: any) => ({ id: d.id, ...d.data() }));
const itemsOf = (uid: string) => docs(`users/${uid}/items`);
const usageRows = async (uid: string) => (await docs("usage")).filter((r: any) => r.userId === uid && r.type === "item_created");
const counter = async (uid: string) => (await h.db.doc(`usage/${uid}`).get()).data()?.currentMonthTotal ?? 0;
const meters = async (uid: string) => (await docs("effects")).filter((e: any) => e.kind === "stripe_meter" && e.uid === uid);
const trialState = async () => (await h.db.collection(`users/${TRIAL_UID}/items`).get()).docs.map((d: any) => ({ id: d.id, data: d.data(), at: d.updateTime.toMillis() }));

test("enforcement on: an account without paid access is refused, and its session stays claimable", async () => {
  await setAccess("alice", "free");
  await trialItem("t-1");
  await trialItem("t-2");
  const before = await trialState();

  const err = errorOf(await claim());
  assert.equal(err.extensions?.code, "plan_free");
  assert.match(err.message, /save items from an anonymous session/);
  assert.deepEqual(await itemsOf("alice"), [], "nothing copied");
  assert.deepEqual(await docs("itemClaims"), [], "nothing marked claimed");
  assert.deepEqual(await usageRows("alice"), []);
  assert.equal(await counter("alice"), 0);
  assert.deepEqual(await meters("alice"), []);
  assert.deepEqual(await trialState(), before, "the workspace's items are only read");

  // Subscribing later: the same session is still claimable in full.
  await setAccess("alice", "paid");
  assert.equal(ok(await claim()).claimFreePlanSession.transferred, 2);
});

test("enforcement on: a paid claim counts each newly saved item once", async () => {
  await setAccess("alice", "paid");
  await trialItem("t-1");
  await trialItem("t-2");

  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 2);
  const ids = out.items.map((i: any) => i.id).sort();
  const copies = await itemsOf("alice");
  assert.deepEqual(copies.map((c: any) => c.id).sort(), ids);
  for (const c of copies) {
    assert.equal(c.billed, true, "counted at the claim");
    assert.equal(c.billedBy, "claim");
  }
  const rows = await usageRows("alice");
  assert.deepEqual(rows.map((r: any) => r.itemId).sort(), ids, "one usage row per copy");
  assert.ok(rows.every((r: any) => r.units === 1));
  assert.equal(await counter("alice"), 2);
  const m = await meters("alice");
  assert.deepEqual(m.map((e: any) => e.itemId).sort(), ids, "one meter intent per copy");
  assert.deepEqual(m.map((e: any) => e.payload.identifier).sort(), ids.map((id: string) => `${id}__claim`));

  // Opening the items reposts them under alice; that first taskId isn't a new item.
  ok(await h.gql(`query { items(lang:"0175"){ id taskId } }`, {}, ALICE));
  assert.equal(await counter("alice"), 2, "the lazy repost doesn't count again");
  assert.equal((await usageRows("alice")).length, 2);
  assert.equal((await meters("alice")).length, 2);
});

test("a retry adds no item, usage or charge, and returns the earlier copies", async () => {
  await setAccess("alice", "paid");
  await trialItem("t-1");
  await trialItem("t-2");
  const first = ok(await claim()).claimFreePlanSession;

  const again = ok(await claim()).claimFreePlanSession;
  assert.equal(again.transferred, 0);
  assert.deepEqual(again.items.map((i: any) => i.id).sort(), first.items.map((i: any) => i.id).sort());
  assert.equal((await itemsOf("alice")).length, 2);
  assert.equal((await usageRows("alice")).length, 2);
  assert.equal(await counter("alice"), 2);
  assert.equal((await meters("alice")).length, 2);

  // New work in the same session: a later claim copies and counts only that.
  await trialItem("t-3");
  const later = ok(await claim()).claimFreePlanSession;
  assert.equal(later.transferred, 1);
  assert.equal(later.items.length, 3);
  assert.equal((await itemsOf("alice")).length, 3);
  assert.equal(await counter("alice"), 3);
  assert.equal((await meters("alice")).length, 3);
});

test("overlapping claims of one session copy and count each item once", async () => {
  await setAccess("alice", "paid");
  for (const id of ["t-1", "t-2", "t-3"]) await trialItem(id);

  const results = await Promise.all([claim(), claim(), claim()]);
  const outs = results.map((r) => ok(r).claimFreePlanSession);
  assert.equal(outs.reduce((n, o) => n + o.transferred, 0), 3, "three copies between them");
  const copies = await itemsOf("alice");
  assert.equal(copies.length, 3);
  assert.deepEqual(copies.map((c: any) => c.claimedFromNamespace), ["ws-a", "ws-a", "ws-a"]);
  assert.equal((await docs("itemClaims")).length, 3);
  assert.equal((await usageRows("alice")).length, 3);
  assert.equal(await counter("alice"), 3);
  assert.equal((await meters("alice")).length, 3);
});

test("enforcement off: the sign-in-only claim works as before, uncounted", async () => {
  delete process.env.FREE_PLAN_ENFORCEMENT;
  await setAccess("alice", "free");
  await trialItem("t-1");
  await trialItem("t-2");

  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 2);
  const copies = await itemsOf("alice");
  assert.equal(copies.length, 2);
  assert.ok(copies.every((c: any) => c.billed === undefined), "not counted");
  assert.deepEqual(await usageRows("alice"), []);
  assert.equal(await counter("alice"), 0);
  assert.deepEqual(await meters("alice"), []);
});

test("a signed-out caller is still refused before any access check", async () => {
  await trialItem("t-1");
  const r = await h.gql(`mutation($t:String!){ claimFreePlanSession(token:$t){ transferred } }`,
    { t: await mintClaimToken({ sessionNamespace: "ws-a", sessionUuid: "u-1" }) });
  assert.match(errorOf(r).message, /Authentication required/);
  assert.deepEqual(await docs("itemClaims"), []);
});
