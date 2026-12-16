// Claiming trial items stays open to every signed-in account, with enforcement
// on (the reviewed Tin plan): claimFreePlanSession is not an authoring gate and
// not a creation. Through the console's GraphQL mutation, as the /claim page
// calls it:
//   - a Tin account (no paid access) claims successfully, while its own
//     creates stay refused with plan_free;
//   - a paid account claims even at its creation cap, where a create is
//     refused;
//   - claiming, then opening the claimed items (the first-read repost through
//     items(lang) and item(id)), leaves the usage counter, usage rows and
//     stripe_meter intents unchanged.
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
const LANG = "0175";

// The stored decision, as the console's resolver writes it.
const setAccess = (uid: string, tier: "paid" | "free") => h.db.doc(`users/${uid}`).set({
  uid,
  subscription: {
    access: tier === "paid"
      ? { tier, reason: "subscription", until: new Date(Date.now() + 30 * 86400e3).toISOString(), verifiedAt: new Date().toISOString(), subscriptionId: "sub_test" }
      : { tier, reason: "no_subscription", until: null, verifiedAt: new Date().toISOString(), subscriptionId: null },
  },
}, { merge: true });
const setSubscription = (uid: string, sub: Record<string, unknown>) => h.db.doc(`users/${uid}`).set({ subscription: sub }, { merge: true });
const setCounter = (uid: string, n: number) => h.db.doc(`usage/${uid}`).set({ currentMonthTotal: n, lastReset: new Date().toISOString(), lastUpdated: new Date().toISOString() });
// n billed items this period: the usage rows the creation gate recounts, and the counter.
const billedItems = async (uid: string, n: number) => {
  for (let i = 0; i < n; i++) {
    await h.db.collection("usage").add({ userId: uid, type: "item_created", units: 1, itemId: `billed-${i}`, lang: LANG, createdAt: new Date() });
  }
  await setCounter(uid, n);
};

const live = (ns: string) => ({ freePlan: true, sessionNamespace: ns, expiresAt: Date.now() + 3_600_000 });
const trialItem = async (id: string, ns = "ws-a") => {
  const code = { root: 1, "1": { tag: "PROG", elts: [] }, id };
  await h.db.doc(`users/${TRIAL_UID}/items/${id}`).set({
    id, name: id, lang: LANG, mark: 1, help: "[]", client: "mcp", created: 1, updated: 1,
    taskId: h.addTask({ lang: LANG, code }), code, ...live(ns),
  });
};
const claim = async (ns = "ws-a", who = ALICE) => h.gql(`mutation($t:String!){
  claimFreePlanSession(token:$t){ transferred items { id lang } }
}`, { t: await mintClaimToken({ sessionNamespace: ns, sessionUuid: `u-${ns}` }) }, who);
const create = () => h.gql(`mutation{ createItem(lang:"${LANG}", name:"new"){ id } }`, {}, ALICE);

const docs = async (path: string) => (await h.db.collection(path).get()).docs.map((d: any) => ({ id: d.id, ...d.data() }));
const itemsOf = (uid: string) => docs(`users/${uid}/items`);
// Everything that counts or charges an item, for one account.
const billing = async (uid: string) => ({
  counter: (await h.db.doc(`usage/${uid}`).get()).data()?.currentMonthTotal ?? 0,
  usageRows: (await docs("usage")).filter((r: any) => r.userId === uid).length,
  meters: (await docs("effects")).filter((e: any) => e.kind === "stripe_meter" && e.uid === uid).length,
  claimMarkers: (await docs("itemClaims")).length,
});
// Open every claimed copy the way the console does: the list, then each item.
const openAll = async (ids: string[]) => {
  const list = ok(await h.gql(`query($l:String!){ items(lang:$l){ id taskId } }`, { l: LANG }, ALICE)).items;
  for (const id of ids) assert.ok(list.some((i: any) => i.id === id), `${id} listed`);
  for (const id of ids) assert.ok(ok(await h.gql(`query($id:String!){ item(id:$id){ id taskId } }`, { id }, ALICE)).item?.taskId, `${id} opens with a task`);
};

test("enforcement on: a Tin account claims its trial items, while its creates stay refused", async () => {
  await setAccess("alice", "free");
  assert.equal(errorOf(await create()).extensions?.code, "plan_free", "enforcement is on for Tin");
  await trialItem("t-1");
  await trialItem("t-2");

  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 2);
  const copies = await itemsOf("alice");
  assert.deepEqual(copies.map((c: any) => c.id).sort(), out.items.map((i: any) => i.id).sort());
  assert.ok(copies.every((c: any) => c.lang === LANG));
  assert.deepEqual(await billing("alice"), { counter: 0, usageRows: 0, meters: 0, claimMarkers: 0 });
});

test("enforcement on: a paid account at its creation cap still claims", async () => {
  await setAccess("alice", "paid");
  await setSubscription("alice", { plan: "demo" }); // not enrolled: 25 included, no overage
  await billedItems("alice", 25);
  // The cap refuses a create (the paid-cap refusal carries the gate's reason, no code).
  assert.match(errorOf(await create()).message, /includes 25 items this month|Item limit reached/, "the creation cap is reached");
  assert.equal((await itemsOf("alice")).length, 0, "nothing created at the cap");
  await trialItem("t-1");
  await trialItem("t-2");
  const before = await billing("alice");

  assert.equal(ok(await claim()).claimFreePlanSession.transferred, 2);
  assert.equal((await itemsOf("alice")).length, 2);
  assert.deepEqual(await billing("alice"), before, "the claim counts nothing against the cap");
});

for (const tier of ["free", "paid"] as const) {
  test(`enforcement on: claiming and opening the claimed items leave usage and meters unchanged (${tier === "free" ? "Tin" : "paid, metered Bronze"})`, async () => {
    await setAccess("alice", tier);
    if (tier === "paid") {
      // Metered Bronze past its included items: a counted item here would meter.
      await setSubscription("alice", { plan: "demo", stripeSubscriptionId: "sub_test", status: "active", overageLimitItems: 25 });
      await billedItems("alice", 30);
    }
    await trialItem("t-1");
    await trialItem("t-2");
    const before = await billing("alice");

    const ids = ok(await claim()).claimFreePlanSession.items.map((i: any) => i.id);
    assert.equal(ids.length, 2);
    assert.deepEqual(await billing("alice"), before, "after the claim");

    await openAll(ids); // first read: the repost gives each copy its task
    await openAll(ids); // a later read changes nothing either
    assert.deepEqual(await billing("alice"), before, "after opening the claimed items");
  });
}
