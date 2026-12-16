// Free plan: the resolver that stores each account's access decision from
// Stripe's current state (console only), its upkeep pass, and new customers.
// Runs on an in-memory store (fixtures/fake-firestore), never a real project.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore, FakeFieldValue } from "./fixtures/fake-firestore.js";
import {
  initFreeAccess, needsRevalidation, reconcileAccess, runPendingCancellations, setSyncStoreForTests, syncAccountFromStripe,
} from "../src/lib/subscription-sync.js";

const BRONZE = "price_bronze_10";
const LEGACY = "price_legacy_0";
const PRO = "price_pro_month";
const METER = "price_bronze_meter";
const NOW = new Date("2026-12-15T12:00:00Z");
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const DAY = 24 * 60 * 60;

let db: FakeFirestore;

beforeEach(() => {
  process.env.STRIPE_BRONZE_MONTHLY_PRICE_ID = BRONZE;
  process.env.STRIPE_FREE_MONTHLY_PRICE_ID = LEGACY;
  process.env.STRIPE_PRO_MONTHLY_PRICE_ID = PRO;
  delete process.env.EVAL_UID;
  db = new FakeFirestore();
  setSyncStoreForTests({ db, FieldValue: FakeFieldValue });
});
afterEach(() => setSyncStoreForTests(null));

/** A Stripe subscription as `subscriptions.list` returns it (price expanded). */
function stripeSub(id: string, over: { status?: string; price?: string; created?: number; end?: number; cancelAtPeriodEnd?: boolean; cancelAt?: number | null } = {}) {
  const end = over.end ?? sec(NOW) + 20 * DAY;
  return {
    id,
    status: over.status ?? "active",
    created: over.created ?? sec(NOW) - 10 * DAY,
    cancel_at_period_end: over.cancelAtPeriodEnd ?? false,
    cancel_at: over.cancelAt ?? null,
    items: { data: [
      { price: { id: over.price ?? BRONZE, recurring: { usage_type: "licensed" } }, current_period_start: end - 30 * DAY, current_period_end: end },
      { price: { id: METER, recurring: { usage_type: "metered" } }, current_period_start: end - 30 * DAY, current_period_end: end },
    ] },
  };
}

/** Stripe with one customer's subscriptions; cancel can be made to fail. */
function fakeStripe(subs: any[]) {
  const calls = { list: 0, cancel: [] as string[] };
  let cancelFails = false;
  const stripe = {
    subscriptions: {
      list: async ({ customer }: any) => { calls.list++; assert.equal(customer, "cus_1"); return { data: subs }; },
      cancel: async (id: string) => {
        if (cancelFails) throw new Error("Stripe is down");
        calls.cancel.push(id);
        const s = subs.find((x) => x.id === id);
        if (!s) { const e: any = new Error("No such subscription"); e.code = "resource_missing"; throw e; }
        s.status = "canceled";
        return s;
      },
    },
  };
  return { stripe, calls, subs, failCancel: (v: boolean) => { cancelFails = v; } };
}

const user = (over: any = {}) => db.put("users", "u1", { stripeCustomerId: "cus_1", ...over });
const stored = () => db.read("users", "u1")!;
const sync = (stripe: any, at = NOW) => syncAccountFromStripe("u1", { stripe, now: () => at });

test("no Stripe customer: Free, without asking Stripe", async () => {
  db.put("users", "u1", {});
  const s = fakeStripe([]);
  const r = await sync(s.stripe);
  assert.equal(r.access.tier, "free");
  assert.equal(s.calls.list, 0);
  assert.equal(stored().subscription.access.tier, "free");
});

test("an active $10 Bronze subscription is paid, until its period end, with the base price stored", async () => {
  user();
  const s = fakeStripe([stripeSub("sub_b")]);
  const r = await sync(s.stripe);
  assert.equal(r.access.tier, "paid");
  assert.equal(r.access.reason, "subscription");
  const sub = stored().subscription;
  assert.equal(sub.plan, "demo");
  assert.equal(sub.status, "active");
  assert.equal(sub.stripeSubscriptionId, "sub_b");
  assert.equal(sub.basePriceId, BRONZE); // the flat price, not the meter
  assert.equal(sub.access.until, sub.currentPeriodEnd);
  assert.equal(sub.stripeReadAt, NOW.toISOString());
});

test("a cancellation whose webhook never came: Stripe says canceled, so the account is Free", async () => {
  user({ subscription: { status: "active", plan: "demo", stripeSubscriptionId: "sub_b", basePriceId: BRONZE,
    access: { tier: "paid", reason: "subscription", until: "2026-12-01T00:00:00.000Z", verifiedAt: "2026-11-01T00:00:00.000Z", subscriptionId: "sub_b" } } });
  const s = fakeStripe([stripeSub("sub_b", { status: "canceled", end: sec(new Date("2026-12-01T00:00:00Z")) })]);
  const r = await sync(s.stripe);
  assert.equal(r.access.tier, "free");
  assert.equal(stored().subscription.status, "canceled");
});

test("cancelling at period end stays paid until Stripe ends it", async () => {
  user();
  const s = fakeStripe([stripeSub("sub_b", { cancelAtPeriodEnd: true, cancelAt: sec(NOW) + 5 * DAY })]);
  const r = await sync(s.stripe);
  assert.equal(r.access.tier, "paid");
  assert.equal(stored().subscription.cancelAtPeriodEnd, true);
  assert.equal(stored().subscription.cancelAt, new Date((sec(NOW) + 5 * DAY) * 1000).toISOString());
});

test("payment failed (past_due, unpaid) keeps the plan", async () => {
  for (const status of ["past_due", "unpaid"]) {
    user();
    const r = await sync(fakeStripe([stripeSub("sub_b", { status })]).stripe);
    assert.equal(r.access.tier, "paid", status);
    assert.equal(r.access.reason, "payment_failed", status);
  }
});

test("abandoned Checkout or unconfirmed setup (a customer, no or incomplete subscription) is Free", async () => {
  user();
  assert.equal((await sync(fakeStripe([]).stripe)).access.tier, "free");
  user();
  assert.equal((await sync(fakeStripe([stripeSub("sub_i", { status: "incomplete" })]).stripe)).access.tier, "free");
  user();
  assert.equal((await sync(fakeStripe([stripeSub("sub_x", { status: "incomplete_expired" })]).stripe)).access.tier, "free");
});

test("a legacy $0 subscriber is Free; buying $10 Bronze takes over and cancels the $0 subscription", async () => {
  user({ subscription: { status: "active", plan: "demo", stripeSubscriptionId: "sub_0" } });
  const s = fakeStripe([stripeSub("sub_0", { price: LEGACY, created: sec(NOW) - 300 * DAY })]);
  assert.equal((await sync(s.stripe)).access.tier, "free");
  assert.deepEqual(s.calls.cancel, []); // nothing supersedes it yet

  s.subs.push(stripeSub("sub_b", { created: sec(NOW) }));
  const r = await sync(s.stripe);
  assert.equal(r.access.tier, "paid");
  assert.equal(r.subscriptionId, "sub_b");
  const after = stored();
  assert.equal(after.subscription.stripeSubscriptionId, "sub_b");
  assert.equal(after.subscription.supersededSubscriptionId, "sub_0");
  assert.deepEqual(s.calls.cancel, ["sub_0"]);
  assert.deepEqual(after.billing.pendingCancellations, []);
  assert.equal(after.billing.pendingCancellationsAt, undefined);
});

test("a superseded subscription that Stripe won't cancel stays pending, and upkeep cancels it later", async () => {
  user({ subscription: { stripeSubscriptionId: "sub_0" } });
  const s = fakeStripe([stripeSub("sub_0", { price: LEGACY, created: 1 }), stripeSub("sub_b")]);
  s.failCancel(true);
  const r = await sync(s.stripe);
  assert.equal(r.access.tier, "paid"); // entitlement doesn't wait for the cleanup
  assert.deepEqual(stored().billing.pendingCancellations, ["sub_0"]);
  assert.ok(stored().billing.pendingCancellationsAt);

  s.failCancel(false);
  const out = await reconcileAccess({ now: new Date(NOW.getTime() + 60_000), stripe: s.stripe });
  assert.equal(out.cancellations, 1);
  assert.deepEqual(stored().billing.pendingCancellations, []);
  assert.equal(stored().billing.pendingCancellationsAt, undefined);
});

test("an already cancelled or missing superseded subscription counts as done", async () => {
  user({ billing: { pendingCancellations: ["sub_gone"], pendingCancellationsAt: NOW.toISOString() } });
  const r = await runPendingCancellations("u1", { stripe: fakeStripe([]).stripe });
  assert.deepEqual(r, { cancelled: ["sub_gone"], failed: [] });
  assert.deepEqual(stored().billing.pendingCancellations, []);
});

test("cleanup keeps an id queued while it ran, and the marker that schedules it", async () => {
  user({ billing: { pendingCancellations: ["sub_0"], pendingCancellationsAt: NOW.toISOString() } });
  const stripe = { subscriptions: {
    list: async () => ({ data: [] }),
    cancel: async (id: string) => {
      // Meanwhile another takeover queues a second id.
      const d = db.read("users", "u1")!;
      d.billing.pendingCancellations.push("sub_1");
      db.put("users", "u1", d);
      return { id };
    },
  } };
  const r = await runPendingCancellations("u1", { stripe });
  assert.deepEqual(r.cancelled, ["sub_0"]);
  assert.deepEqual(stored().billing.pendingCancellations, ["sub_1"]);
  assert.ok(stored().billing.pendingCancellationsAt, "the marker stays while sub_1 is pending");
});

test("a paid canonical in payment failure is never taken over", async () => {
  user({ subscription: { stripeSubscriptionId: "sub_b" } });
  const r = await sync(fakeStripe([stripeSub("sub_b", { status: "past_due" }), stripeSub("sub_p", { price: PRO, created: sec(NOW) })]).stripe);
  assert.equal(r.subscriptionId, "sub_b");
  assert.equal(r.access.reason, "payment_failed");
});

test("takeover from a failed signup (incomplete_expired canonical)", async () => {
  user({ subscription: { stripeSubscriptionId: "sub_x" } });
  const r = await sync(fakeStripe([stripeSub("sub_x", { status: "incomplete_expired" }), stripeSub("sub_b", { created: sec(NOW) })]).stripe);
  assert.equal(r.subscriptionId, "sub_b");
  assert.equal(r.access.tier, "paid");
});

test("an unknown price is Free and never rewrites the stored plan", async () => {
  user({ subscription: { plan: "pro", stripeSubscriptionId: "sub_u" } });
  const r = await sync(fakeStripe([stripeSub("sub_u", { price: "price_unknown" })]).stripe);
  assert.equal(r.access.tier, "free");
  assert.equal(stored().subscription.plan, "pro");
});

test("comped is paid with no subscription; a later read of Stripe keeps it", async () => {
  user({ billing: { comped: true } });
  const r = await sync(fakeStripe([]).stripe);
  assert.equal(r.access.tier, "paid");
  assert.equal(r.access.reason, "comped");
});

test("a slow Stripe response from before a cancellation never restores paid access", async () => {
  user({ subscription: { status: "active", stripeSubscriptionId: "sub_b" } });
  let release!: (v: any) => void;
  const slow = new Promise((r) => { release = r; });
  let calls = 0;
  const stripe = { subscriptions: {
    // The first read is slow and answers with the state before the
    // cancellation; the second, started later, answers at once with it.
    list: async () => (++calls === 1 ? slow : { data: [stripeSub("sub_b", { status: "canceled" })] }),
    cancel: async () => ({}),
  } };
  // A real clock, as in production: the time is taken around the Stripe read.
  const clock = () => new Date();
  const a = syncAccountFromStripe("u1", { stripe, now: clock });
  while (calls < 1) await new Promise((r) => setImmediate(r));
  const b = await syncAccountFromStripe("u1", { stripe, now: clock });
  await new Promise((r) => setTimeout(r, 5)); // the slow answer arrives later by the clock too
  assert.equal(b.access.tier, "free");
  release({ data: [stripeSub("sub_b")] }); // arrives last, but was read first
  const late = await a;
  assert.equal(late.written, false);
  assert.equal(stored().subscription.access.tier, "free");
  assert.equal(stored().subscription.status, "canceled");
});

test("of two syncs, the one that started later wins even if it answers first and the earlier one is newer by the clock", async () => {
  user();
  let release!: (v: any) => void;
  const slow = new Promise((r) => { release = r; });
  let calls = 0;
  const stripe = { subscriptions: {
    list: async () => (++calls === 1 ? slow : { data: [stripeSub("sub_b", { status: "canceled" })] }),
    cancel: async () => ({}),
  } };
  // The earlier sync's clock is ahead (another instance): the fence, not the
  // clock, decides.
  const a = syncAccountFromStripe("u1", { stripe, now: () => new Date(NOW.getTime() + 60_000) });
  while (calls < 1) await new Promise((r) => setImmediate(r));
  await syncAccountFromStripe("u1", { stripe, now: () => NOW });
  release({ data: [stripeSub("sub_b")] });
  assert.equal((await a).written, false);
  assert.equal(stored().subscription.access.tier, "free");
});

test("a Stripe error throws and leaves the stored decision", async () => {
  user({ subscription: { access: { tier: "paid", reason: "subscription", until: null, verifiedAt: NOW.toISOString(), subscriptionId: "sub_b" } } });
  const stripe = { subscriptions: { list: async () => { throw new Error("rate limited"); }, cancel: async () => ({}) } };
  await assert.rejects(sync(stripe), /rate limited/);
  assert.equal(stored().subscription.access.tier, "paid");
});

test("a new Stripe customer starts Free; an existing decision is kept", async () => {
  db.put("users", "u1", { stripeCustomerId: "cus_1" });
  await initFreeAccess("u1", NOW);
  assert.equal(stored().subscription.access.tier, "free");
  assert.equal(stored().subscription.access.reason, "no_subscription");
  assert.equal(stored().stripeCustomerId, "cus_1"); // merged, not replaced

  db.put("users", "u2", { subscription: { access: { tier: "paid", reason: "comped" } } });
  await initFreeAccess("u2", NOW);
  assert.equal(db.read("users", "u2")!.subscription.access.tier, "paid");
});

test("when a stored decision is checked again", () => {
  const now = NOW.getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const fresh = { status: "active", basePriceId: BRONZE, access: { tier: "paid", until: iso(now + 86_400_000), verifiedAt: iso(now - 60_000) } };
  assert.equal(needsRevalidation(fresh, now), false);
  assert.equal(needsRevalidation(undefined, now), true); // nothing stored
  assert.equal(needsRevalidation({ ...fresh, basePriceId: undefined, access: fresh.access } as any, now), false); // present key, null-ish value
  const { basePriceId: _drop, ...noBase } = fresh;
  assert.equal(needsRevalidation(noBase, now), true); // written before basePriceId existed
  assert.equal(needsRevalidation({ ...fresh, access: { ...fresh.access, until: iso(now - 1) } }, now), true); // period passed
  assert.equal(needsRevalidation({ ...fresh, access: { ...fresh.access, verifiedAt: iso(now - 25 * 3600_000) } }, now), true); // a day old
  assert.equal(needsRevalidation({ ...fresh, status: "past_due" }, now), false); // not active, but checked a minute ago
  assert.equal(needsRevalidation({ ...fresh, status: "past_due", access: { ...fresh.access, verifiedAt: iso(now - 11 * 60_000) } }, now), true);
});

test("upkeep: a paid decision whose period passed is synced; a Stripe-linked account with no decision is found", async () => {
  db.put("users", "expired", { stripeCustomerId: "cus_1", subscription: { stripeSubscriptionId: "sub_b",
    access: { tier: "paid", reason: "subscription", until: "2026-12-01T00:00:00.000Z", verifiedAt: NOW.toISOString(), subscriptionId: "sub_b" } } });
  db.put("users", "undecided", { stripeCustomerId: "cus_1" });
  db.put("users", "anon", {});
  const s = fakeStripe([stripeSub("sub_b", { status: "canceled" })]);
  const out = await reconcileAccess({ now: NOW, stripe: s.stripe });
  assert.equal(out.discovered, 1);
  assert.equal(out.failed, 0);
  assert.equal(db.read("users", "expired")!.subscription.access.tier, "free");
  assert.equal(db.read("users", "undecided")!.subscription.access.tier, "free");
  assert.equal(db.read("users", "anon")!.subscription, undefined);
  // The discovery pass finished the list, so its cursor starts over next time.
  assert.equal(db.read("billing_jobs", "access-discovery")!.cursor, null);
});
