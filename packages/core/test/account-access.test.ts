// Free plan (read-only accounts): the access rule, the canonical subscription,
// and reading the stored decision.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  AccessUnverifiedError, chooseCanonical, computeAccess, readAccess, setAccessVerifier, STALE_GRACE_MS, type SubLike,
} from "../src/lib/account-access.js";
import { isPaidBasePrice, payAsYouGoEnabled } from "../src/lib/plans-config.js";
import { ReadOnlyAccountError, isAccessRefusal } from "../src/errors.js";

const BRONZE = "price_bronze_10";
const LEGACY = "price_legacy_0";
const PRO = "price_pro_month";

beforeEach(() => {
  process.env.STRIPE_BRONZE_MONTHLY_PRICE_ID = BRONZE;
  process.env.STRIPE_FREE_MONTHLY_PRICE_ID = LEGACY;
  process.env.STRIPE_PRO_MONTHLY_PRICE_ID = PRO;
  delete process.env.EVAL_UID;
  setAccessVerifier(null);
});

const sub = (over: Partial<SubLike>): SubLike => ({ id: "sub_1", status: "active", created: 100, basePriceId: BRONZE, currentPeriodEnd: 2_000_000_000, ...over });

test("positive price match: only configured paid prices count", () => {
  assert.equal(isPaidBasePrice(BRONZE), true);
  assert.equal(isPaidBasePrice(PRO), true);
  assert.equal(isPaidBasePrice(LEGACY), false);
  assert.equal(isPaidBasePrice("price_unknown"), false);
  assert.equal(isPaidBasePrice(null), false);
  // An unset legacy env never makes the $0 price paid.
  delete process.env.STRIPE_FREE_MONTHLY_PRICE_ID;
  assert.equal(isPaidBasePrice(LEGACY), false);
  // Nor does an unset paid env make anything paid.
  delete process.env.STRIPE_BRONZE_MONTHLY_PRICE_ID;
  assert.equal(isPaidBasePrice(BRONZE), false);
  assert.equal(isPaidBasePrice(undefined), false);
});

test("the access matrix", () => {
  const paid = (s: SubLike | null, extra = {}) => computeAccess({ uid: "u1", sub: s, ...extra });
  for (const status of ["active", "trialing"]) assert.deepEqual([paid(sub({ status })).tier, paid(sub({ status })).reason], ["paid", "subscription"]);
  for (const status of ["past_due", "unpaid"]) assert.deepEqual([paid(sub({ status })).tier, paid(sub({ status })).reason], ["paid", "payment_failed"]);
  assert.equal(paid(sub({ status: "canceling" })).tier, "paid");
  for (const status of ["canceled", "incomplete", "incomplete_expired", "paused"]) assert.equal(paid(sub({ status })).tier, "free", status);
  assert.deepEqual([paid(sub({ basePriceId: LEGACY })).tier, paid(sub({ basePriceId: LEGACY })).reason], ["free", "legacy_free"]);
  assert.equal(paid(sub({ basePriceId: "price_unknown" })).reason, "unknown_price");
  assert.deepEqual([paid(null).tier, paid(null).reason], ["free", "no_subscription"]);
  // Comped and system accounts are paid with no subscription.
  assert.deepEqual([paid(null, { comped: true }).tier, paid(null, { comped: true }).reason], ["paid", "comped"]);
  process.env.EVAL_UID = "u1";
  assert.deepEqual([paid(null).tier, paid(null).reason], ["paid", "system"]);
});

test("a cancelling subscription stays paid until its cancellation date", () => {
  const a = computeAccess({ uid: "u1", sub: sub({ cancelAtPeriodEnd: true, cancelAt: 1_900_000_000 }) });
  assert.equal(a.tier, "paid");
  assert.equal(a.until, new Date(1_900_000_000 * 1000).toISOString());
});

test("losing a paid subscription records when the account became Free", () => {
  const before = computeAccess({ uid: "u1", sub: sub({}) });
  const after = computeAccess({ uid: "u1", sub: null, previous: before, now: new Date("2027-01-20T00:00:00Z") });
  assert.deepEqual([after.tier, after.reason, after.since], ["free", "canceled", "2027-01-20T00:00:00.000Z"]);
});

test("canonical: an entitling canonical is never replaced, even past_due", () => {
  const old = sub({ id: "sub_old", status: "past_due", created: 1 });
  const fresh = sub({ id: "sub_new", status: "active", created: 2 });
  assert.equal(chooseCanonical([old, fresh], "sub_old").canonical?.id, "sub_old");
});

test("canonical: a paid active subscription takes over from every non-entitling state", () => {
  const paidNew = sub({ id: "sub_new", created: 5 });
  for (const prev of [
    sub({ id: "sub_prev", status: "incomplete_expired" }),
    sub({ id: "sub_prev", status: "canceled" }),
    sub({ id: "sub_prev", status: "incomplete" }),
    sub({ id: "sub_prev", status: "paused" }),
    sub({ id: "sub_prev", basePriceId: LEGACY }),
    sub({ id: "sub_prev", basePriceId: "price_unknown" }),
  ]) {
    assert.equal(chooseCanonical([prev, paidNew], "sub_prev").canonical?.id, "sub_new", `${prev.status}/${prev.basePriceId}`);
  }
  assert.equal(chooseCanonical([paidNew], null).canonical?.id, "sub_new");
});

test("canonical: a takeover from a live legacy $0 subscription supersedes it", () => {
  const legacy = sub({ id: "sub_legacy", basePriceId: LEGACY, created: 1 });
  const paidNew = sub({ id: "sub_new", created: 2 });
  assert.deepEqual(chooseCanonical([legacy, paidNew], "sub_legacy"), { canonical: paidNew, supersede: ["sub_legacy"] });
  // Order and repetition of the inputs don't change the answer.
  assert.deepEqual(chooseCanonical([paidNew, legacy, paidNew], "sub_new"), { canonical: paidNew, supersede: ["sub_legacy"] });
  // No paid subscription: the legacy one stays canonical and nothing is cancelled.
  assert.deepEqual(chooseCanonical([legacy], "sub_legacy"), { canonical: legacy, supersede: [] });
});

test("canonical: a past_due paid subscription is found when the cache was lost", () => {
  const pd = sub({ id: "sub_pd", status: "past_due" });
  assert.equal(chooseCanonical([pd], null).canonical?.id, "sub_pd");
});

test("readAccess: stored decisions, staleness, and no guess for a missing record", async () => {
  const now = Date.parse("2027-02-01T00:00:00Z");
  const paidUntil = (until: string) => ({ subscription: { access: { tier: "paid", reason: "subscription", until, verifiedAt: "x", subscriptionId: "s" } } });
  assert.equal((await readAccess("u1", { now, userData: paidUntil("2027-02-01T00:00:00Z") })).tier, "paid");
  assert.equal((await readAccess("u1", { now: now + STALE_GRACE_MS - 1, userData: paidUntil("2027-02-01T00:00:00Z") })).tier, "paid");
  const stale = await readAccess("u1", { now: now + STALE_GRACE_MS + 1, userData: paidUntil("2027-02-01T00:00:00Z") });
  assert.deepEqual([stale.tier, stale.reason], ["free", "stale"]);
  assert.equal((await readAccess("u1", { now, userData: { subscription: { access: { tier: "free", reason: "canceled" } } } })).tier, "free");
  // No record, no Stripe customer: Free.
  assert.equal((await readAccess("u1", { now, userData: {} })).tier, "free");
  // No record, a Stripe customer (made before any payment): never paid on a guess.
  await assert.rejects(readAccess("u1", { now, userData: { stripeCustomerId: "cus_1" } }), AccessUnverifiedError);
  setAccessVerifier(async () => { throw new Error("console down"); });
  await assert.rejects(readAccess("u1", { now, userData: { stripeCustomerId: "cus_1" } }), AccessUnverifiedError);
  setAccessVerifier(async () => ({ tier: "free", reason: "no_subscription", until: null, verifiedAt: "x", subscriptionId: null }));
  assert.equal((await readAccess("u1", { now, userData: { stripeCustomerId: "cus_1" } })).tier, "free");
  // Comped needs no record.
  assert.equal((await readAccess("u1", { now, userData: { billing: { comped: true } } })).reason, "comped");
});

test("payment failure keeps Bronze pay-as-you-go", () => {
  for (const status of ["active", "trialing", "past_due", "unpaid"]) {
    assert.equal(payAsYouGoEnabled({ plan: "demo", status, stripeSubscriptionId: "s" }), true, status);
  }
  for (const status of ["canceled", "incomplete", "incomplete_expired"]) {
    assert.equal(payAsYouGoEnabled({ plan: "demo", status, stripeSubscriptionId: "s" }), false, status);
  }
});

test("the refusal is typed and recognised by every catch", () => {
  const err = new ReadOnlyAccountError("edit", "legacy_free");
  assert.equal(err.code, "plan_free");
  assert.equal(err.status, 403);
  assert.equal((err.extensions as any).code, "plan_free");
  assert.equal((err.extensions as any).reason, "legacy-free");
  assert.equal((err.extensions as any).op, "edit");
  assert.match(err.message, /console\.graffiticode\.org\/billing/);
  assert.equal(isAccessRefusal(err), true);
  assert.equal(isAccessRefusal(new AccessUnverifiedError()), true);
  assert.equal(isAccessRefusal(new Error("x")), false);
});
