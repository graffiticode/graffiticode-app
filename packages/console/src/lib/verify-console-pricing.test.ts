/**
 * The deploy's candidate check (verify/console.mjs) against the real pricing
 * page: it passes on the page the current plans render, and refuses a revision
 * whose page still shows a stale Bronze price.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPricingPage } from './pricing-page';
import { PLANS } from '@graffiticode-app/core/lib/plans-config';
import verify from '../../../../verify/console.mjs';

const config = (plans: any) => ({
  brand: { name: 'Graffiticode', links: {} },
  hosts: { console: 'https://console.example.org/', app: '', api: '', auth: '', mcp: '', languageServer: '', thumbnails: '' },
  billing: { stripePublishableKey: null, plans },
  freePlan: { enabled: true, itemTtlHours: 48 },
}) as any;

function candidate(html: string, status = 200, missing: string[] = []) {
  const health = { missing };
  const seen: string[] = [];
  const fetch = async (url: string, init: any) => {
    seen.push(url);
    assert.equal(init?.headers?.cookie, undefined); // signed out
    if (url.endsWith('/pricing')) return { status, text: async () => html };
    return { status: 200, json: async () => ({ effectiveProtocol: 2, minProtocol: 2, missingPaidPriceEnvs: health.missing, freePlanEnforcement: 'off' }) };
  };
  const logs: string[] = [];
  return { seen, logs, run: () => verify({ candidateUrl: 'https://cand', headers: {}, fetch, log: (m: string) => logs.push(m) }) };
}

test('verifier passes on the page the current plans render ($10 Bronze)', async () => {
  const c = candidate(renderPricingPage(config(PLANS)));
  await c.run();
  assert.deepEqual(c.seen, ['https://cand/api/health?deep=1', 'https://cand/pricing']);
  assert.ok(c.logs.some((l) => l.includes('Bronze $10/month')));
});

test('verifier refuses a page that still shows Bronze at $0', async () => {
  const stale = { ...PLANS, demo: { ...PLANS.demo, basePriceMonthly: 0 } };
  const c = candidate(renderPricingPage(config(stale)));
  await assert.rejects(c.run(), /Bronze monthly fee is \$0, expected \$10/);
});

test('verifier refuses when /pricing does not answer 200', async () => {
  const c = candidate('', 503);
  await assert.rejects(c.run(), /\/pricing: expected 200, got 503/);
});

test('verifier refuses a candidate missing a paid price env (Free plan: paid needs a price match)', async () => {
  const c = candidate(renderPricingPage(config(PLANS)), 200, ['STRIPE_BRONZE_MONTHLY_PRICE_ID']);
  await assert.rejects(c.run(), /missing paid price env\(s\): STRIPE_BRONZE_MONTHLY_PRICE_ID/);
});
