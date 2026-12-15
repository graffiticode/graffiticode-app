import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subscriptionPeriod, bronzeCreatedCap } from './subscription-period';
import { defaultOverageCapUsd, overageDollarsToItems } from '@graffiticode-app/core/lib/plans-config';

const LEGACY = 'price_bronze_legacy_0';
const PAID = 'price_bronze_10';
const METER = 'price_bronze_meter';
const planOf = (id: string | undefined) => (id === LEGACY || id === PAID ? 'demo' : undefined);

const sec = (iso: string) => Date.parse(iso) / 1000;
// A mid-month signup: Stripe's own period runs from the 20th to the 20th.
const SIGNUP = '2026-12-20T15:00:00.000Z';
const NEXT = '2027-01-20T15:00:00.000Z';

function created(basePrice: string) {
  return {
    id: 'sub_1',
    items: {
      data: [
        // Metered item first, so "first item" and "base item" differ.
        { price: { id: METER }, current_period_start: sec('2026-12-01T00:00:00.000Z'), current_period_end: sec('2026-12-31T00:00:00.000Z') },
        { price: { id: basePrice }, current_period_start: sec(SIGNUP), current_period_end: sec(NEXT) },
      ],
    },
  };
}

const deps = { defaultOverageCapUsd, overageDollarsToItems };

test('paid Bronze signup on the 20th stores Stripe\'s period from the base item', () => {
  const p = subscriptionPeriod({
    eventType: 'customer.subscription.created',
    subscription: created(PAID),
    planOf,
    legacyFreePriceId: LEGACY,
    now: new Date(SIGNUP),
  });
  assert.equal(p.baseItem.price.id, PAID);
  assert.equal(p.anchorsFirstPeriod, false);
  assert.equal(p.currentPeriodStart, SIGNUP);
  assert.equal(p.currentPeriodEnd, NEXT);
  // Usage from before signup (the 5th) falls outside the paid window.
  const preSignupUsage = Date.parse('2026-12-05T10:00:00.000Z');
  assert.ok(preSignupUsage < Date.parse(p.currentPeriodStart!));
});

test('legacy $0 Bronze enrollment still anchors its first period to the calendar month', () => {
  const p = subscriptionPeriod({
    eventType: 'customer.subscription.created',
    subscription: created(LEGACY),
    planOf,
    legacyFreePriceId: LEGACY,
    now: new Date(SIGNUP),
  });
  assert.equal(p.anchorsFirstPeriod, true);
  assert.equal(p.currentPeriodStart, '2026-12-01T00:00:00.000Z');
  assert.equal(p.currentPeriodEnd, NEXT);
});

test('legacy price on a later event is not re-anchored', () => {
  const p = subscriptionPeriod({
    eventType: 'customer.subscription.updated',
    subscription: created(LEGACY),
    planOf,
    legacyFreePriceId: LEGACY,
    now: new Date(SIGNUP),
  });
  assert.equal(p.anchorsFirstPeriod, false);
  assert.equal(p.currentPeriodStart, SIGNUP);
});

test('anchoring is decided by the configured legacy price id only', () => {
  // No legacy id configured: nothing anchors, even on a created event.
  const p = subscriptionPeriod({
    eventType: 'customer.subscription.created',
    subscription: created(LEGACY),
    planOf,
    legacyFreePriceId: undefined,
    now: new Date(SIGNUP),
  });
  assert.equal(p.anchorsFirstPeriod, false);
  assert.equal(p.currentPeriodStart, SIGNUP);
});

for (const price of [PAID, LEGACY]) {
  test(`cap for a new Bronze subscription (${price}): default is $10 / 25 items`, () => {
    assert.deepEqual(bronzeCreatedCap(undefined, 'demo', deps), { overageLimitUsd: 10, overageLimitItems: 25 });
    assert.deepEqual(bronzeCreatedCap('', 'demo', deps), { overageLimitUsd: 10, overageLimitItems: 25 });
    assert.deepEqual(bronzeCreatedCap('0', 'demo', deps), { overageLimitUsd: 10, overageLimitItems: 25 });
    assert.deepEqual(bronzeCreatedCap('abc', 'demo', deps), { overageLimitUsd: 10, overageLimitItems: 25 });
  });

  test(`cap for a new Bronze subscription (${price}): a customer-selected cap is respected`, () => {
    assert.deepEqual(bronzeCreatedCap('20', 'demo', deps), { overageLimitUsd: 20, overageLimitItems: 50 });
  });
}
