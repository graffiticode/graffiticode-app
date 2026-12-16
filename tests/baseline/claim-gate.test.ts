// The claim gate (core/src/claims.ts claimFreePlanSession), through the console's
// GraphQL mutation, so a direct call meets the same rule as the /claim page:
//   - enforcement on: an account without paid access is refused with plan_free
//     before anything is copied, and the session stays claimable;
//   - enforcement on: a paid claim counts each newly saved item once (usage row,
//     period counter, one stripe_meter intent), and the lazy repost doesn't
//     count it again;
//   - a retry, or overlapping claims, add no item, usage or meter intent;
//   - the newly billable items must fit the remaining allowance, checked and
//     reserved in the claim's transaction; otherwise nothing is saved;
//   - sponsored items are saved at units: 0, need no allowance and charge no one;
//   - links are single-owner with enforcement on;
//   - enforcement off: the sign-in-only claim works as before, uncounted and
//     repeatable, for any signed-in account.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf, ok } from "./helpers";

let h: Harness;
let mintClaimToken: any;
let isLanguageSponsored: any;
let enforcement: string | undefined;
before(async () => {
  h = await start();
  enforcement = process.env.FREE_PLAN_ENFORCEMENT;
  ({ mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token"));
  ({ isLanguageSponsored } = await import("@graffiticode-app/core/lib/languages"));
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
const BOB = { token: userToken("bob") };

// The stored decision, as the console's resolver writes it.
const setAccess = (uid: string, tier: "paid" | "free") => h.db.doc(`users/${uid}`).set({
  uid,
  subscription: {
    access: tier === "paid"
      ? { tier, reason: "subscription", until: new Date(Date.now() + 30 * 86400e3).toISOString(), verifiedAt: new Date().toISOString(), subscriptionId: "sub_test" }
      : { tier, reason: "no_subscription", until: null, verifiedAt: new Date().toISOString(), subscriptionId: null },
  },
}, { merge: true });

// The cached subscription the allowance is read from, and the period counter.
const setSubscription = (uid: string, sub: Record<string, unknown>) => h.db.doc(`users/${uid}`).set({ subscription: sub }, { merge: true });
const setCounter = (uid: string, n: number) => h.db.doc(`usage/${uid}`).set({ currentMonthTotal: n, lastReset: new Date().toISOString(), lastUpdated: new Date().toISOString() });
// Paid Bronze: metered past its 25 included items, up to its overage cap.
const METERED_BRONZE = { plan: "demo", stripeSubscriptionId: "sub_test", status: "active", overageLimitItems: 25 };

const live = (ns: string) => ({ freePlan: true, sessionNamespace: ns, expiresAt: Date.now() + 3_600_000 });
const trialItem = async (id: string, ns = "ws-a", lang = "0175") => {
  const code = { root: 1, "1": { tag: "PROG", elts: [] }, id };
  await h.db.doc(`users/${TRIAL_UID}/items/${id}`).set({
    id, name: id, lang, mark: 1, help: "[]", client: "mcp", created: 1, updated: 1,
    taskId: h.addTask({ lang, code }), code, ...live(ns),
  });
};

const claim = async (ns = "ws-a", who = ALICE) => h.gql(`mutation($t:String!){
  claimFreePlanSession(token:$t){ transferred items { id lang } }
}`, { t: await mintClaimToken({ sessionNamespace: ns, sessionUuid: `u-${ns}` }) }, who);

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

test("the claim must fit the remaining allowance: an exact fit is saved", async () => {
  await setAccess("alice", "paid");
  await setSubscription("alice", METERED_BRONZE);
  await setCounter("alice", 48); // 25 included + 25 cap = 50: 2 left
  await trialItem("t-1");
  await trialItem("t-2");
  assert.equal(ok(await claim()).claimFreePlanSession.transferred, 2);
  assert.equal(await counter("alice"), 50);
  assert.equal((await meters("alice")).length, 2);
});

test("one item over the spend cap refuses the whole claim, and the session stays claimable", async () => {
  await setAccess("alice", "paid");
  await setSubscription("alice", METERED_BRONZE);
  await setCounter("alice", 48);
  for (const id of ["t-1", "t-2", "t-3"]) await trialItem(id);
  const before = await trialState();

  const err = errorOf(await claim());
  assert.equal(err.extensions?.code, "overage_cap");
  assert.equal(err.extensions?.needed, 3);
  assert.equal(err.extensions?.remaining, 2);
  assert.match(err.message, /Nothing was saved/);
  assert.deepEqual(await itemsOf("alice"), []);
  assert.deepEqual(await docs("itemClaims"), []);
  assert.deepEqual(await usageRows("alice"), []);
  assert.equal(await counter("alice"), 48);
  assert.deepEqual(await meters("alice"), []);
  assert.deepEqual(await trialState(), before);

  // Raising the cap: the same link now saves everything.
  await setSubscription("alice", { ...METERED_BRONZE, overageLimitItems: 30 });
  assert.equal(ok(await claim()).claimFreePlanSession.transferred, 3);
  assert.equal(await counter("alice"), 51);
});

test("a hard-capped plan refuses a claim past its included items", async () => {
  await setAccess("alice", "paid");
  await setSubscription("alice", { plan: "demo" }); // not enrolled: 25 included, no overage
  await setCounter("alice", 24);
  await trialItem("t-1");
  await trialItem("t-2");
  const err = errorOf(await claim());
  assert.equal(err.extensions?.code, "plan_item_limit");
  assert.equal(err.extensions?.remaining, 1);
  assert.deepEqual(await itemsOf("alice"), []);
  assert.equal(await counter("alice"), 24);
});

test("concurrent claims can't spend the same allowance", async () => {
  await setAccess("alice", "paid");
  await setSubscription("alice", METERED_BRONZE);
  await setCounter("alice", 48); // room for 2
  await trialItem("a-1", "ws-a");
  await trialItem("a-2", "ws-a");
  await trialItem("b-1", "ws-b");
  await trialItem("b-2", "ws-b");

  const [ra, rb] = await Promise.all([claim("ws-a"), claim("ws-b")]);
  const outcomes = [ra, rb].map((r) => (r.body.errors ? errorOf(r).extensions?.code : ok(r).claimFreePlanSession.transferred));
  assert.deepEqual([...outcomes].sort(), [2, "overage_cap"].sort(), JSON.stringify(outcomes));
  assert.equal(await counter("alice"), 50);
  assert.equal((await itemsOf("alice")).length, 2);
  assert.equal((await meters("alice")).length, 2);
  // The refused session has no markers: it stays claimable.
  const refused = ra.body.errors ? "ws-a" : "ws-b";
  assert.ok((await docs("itemClaims")).every((m: any) => m.sessionNamespace !== refused));
});

test("sponsored items are saved at units: 0: no allowance, no meter, no sponsor charge", async () => {
  assert.ok(isLanguageSponsored("0000"), "L0000 is sponsored in this installation");
  await setAccess("alice", "paid");
  await setSubscription("alice", { plan: "demo" });
  await setCounter("alice", 24); // room for 1 billable item
  await trialItem("t-ordinary", "ws-a", "0175");
  await trialItem("t-sponsored", "ws-a", "0000");

  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 2, "the sponsored copy needs no allowance");
  assert.equal(await counter("alice"), 25, "only the ordinary copy counts");
  const rows = await usageRows("alice");
  assert.equal(rows.length, 2);
  const sponsored = rows.find((r: any) => r.lang === "0000");
  assert.equal(sponsored.units, 0);
  assert.equal(sponsored.nonBillableReason, "sponsored");
  assert.equal(rows.find((r: any) => r.lang === "0175").units, 1);
  const m = await meters("alice");
  assert.equal(m.length, 1, "the sponsored copy isn't metered");
  // Its sponsor was charged when the trial item was made, not again now.
  const all = await docs("usage");
  assert.ok(all.every((r: any) => r.userId === "alice" || r.id === "alice"), JSON.stringify(all.map((r: any) => r.userId)));
  assert.deepEqual((await docs("effects")).filter((e: any) => e.uid !== "alice"), []);
});

test("enforcement on: a link is single-owner; a second account can't claim saved items", async () => {
  await setAccess("alice", "paid");
  await setAccess("bob", "paid");
  await trialItem("t-1");
  assert.equal(ok(await claim("ws-a", ALICE)).claimFreePlanSession.transferred, 1);

  const err = errorOf(await claim("ws-a", BOB));
  assert.match(err.message, /already saved to another account/);
  assert.deepEqual(await itemsOf("bob"), []);
  assert.deepEqual(await usageRows("bob"), []);

  // New work in the session after alice's claim is still claimable, by anyone.
  await trialItem("t-2");
  const bob = ok(await claim("ws-a", BOB)).claimFreePlanSession;
  assert.equal(bob.transferred, 1);
  assert.equal(bob.items.length, 1, "alice's copy isn't returned to bob");
});

test("enforcement off: two signed-in accounts can each claim the same link, as before", async () => {
  delete process.env.FREE_PLAN_ENFORCEMENT;
  await trialItem("t-1");
  await trialItem("t-2");
  assert.equal(ok(await claim("ws-a", ALICE)).claimFreePlanSession.transferred, 2);
  assert.equal(ok(await claim("ws-a", BOB)).claimFreePlanSession.transferred, 2);
  assert.equal(ok(await claim("ws-a", ALICE)).claimFreePlanSession.transferred, 2, "a repeat copies again, as before");
  assert.equal((await itemsOf("alice")).length, 4);
  assert.equal((await itemsOf("bob")).length, 2);
  assert.deepEqual(await docs("itemClaims"), [], "no claim markers");
  assert.deepEqual(await usageRows("alice"), []);
  assert.deepEqual(await usageRows("bob"), []);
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
