import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPricingPage, PUBLIC_PLAN_IDS } from './pricing-page';

const plan = (displayName: string, basePriceMonthly: number, includedItems: number, overageRatePerItem: number | null, tier: number, hardCap = false) =>
  ({ displayName, basePriceMonthly, basePriceAnnual: basePriceMonthly * 10, includedItems, overageRatePerItem, tier, hardCap });

const config = (plans: Record<string, ReturnType<typeof plan>>) => ({
  brand: { name: 'Graffiticode', links: {} },
  hosts: { console: 'https://console.example.org/', app: '', api: '', auth: '', mcp: '', languageServer: '', thumbnails: '' },
  billing: { stripePublishableKey: null, plans },
  freePlan: { enabled: true, itemTtlHours: 48 },
}) as any;

const current = {
  demo: plan('Bronze', 0, 25, 0.4, 0, true),
  starter: plan('Starter', 10, 500, 0.1, 1),
  pro: plan('Silver', 100, 500, 0.2, 2),
  teams: plan('Gold', 1000, 10000, 0.1, 3),
  platinum: plan('Platinum', 10000, 200000, 0.05, 4),
};

const row = (html: string, id: string) => html.match(new RegExp(`<tr id="plan-${id}"[\\s\\S]*?</tr>`))?.[0] ?? '';

test('lists Tin (read-only), then Bronze, Silver and Gold only', () => {
  const html = renderPricingPage(config(current));
  assert.deepEqual([...html.matchAll(/data-plan="(\w+)"/g)].map(m => m[1]), ['free', ...PUBLIC_PLAN_IDS]);
  // Free is the read-only state without a subscription.
  assert.match(row(html, 'free'), /Tin<\/th>[\s\S]*\$0<\/td>[\s\S]*Not offered[\s\S]*rename, mark and publish/);
  assert.doesNotMatch(html, /Starter|Platinum/);
});

test('prices come from the billing plans', () => {
  const html = renderPricingPage(config(current));
  assert.match(row(html, 'demo'), /\$0<\/td>[\s\S]*>25<\/td>[\s\S]*\$0\.40/);
  assert.match(row(html, 'pro'), /\$100<\/td>[\s\S]*>500<\/td>[\s\S]*\$0\.20/);
  assert.match(row(html, 'teams'), /\$1,000<\/td>[\s\S]*>10,000<\/td>[\s\S]*\$0\.10/);
  // A change to the plans changes the page, with no edit here.
  const changed = renderPricingPage(config({ ...current, demo: plan('Bronze', 10, 25, 0.4, 0) }));
  assert.match(row(changed, 'demo'), /\$10<\/td>[\s\S]*>25<\/td>[\s\S]*\$0\.40/);
  assert.doesNotMatch(row(changed, 'demo'), /spend cap/);
});

test('states the anonymous item lifetime from the free plan', () => {
  assert.match(renderPricingPage(config(current)), /kept for 48 hours/);
  const off = config(current); off.freePlan = { enabled: false, itemTtlHours: 48 };
  assert.doesNotMatch(renderPricingPage(off), /without an account/);
});

test('escapes the brand name and links to the console', () => {
  const c = config(current); c.brand.name = 'A <b>&</b>';
  const html = renderPricingPage(c);
  assert.match(html, /A &lt;b&gt;&amp;&lt;\/b&gt; pricing/);
  assert.match(html, /href="https:\/\/console\.example\.org\/pricing"/);
});
