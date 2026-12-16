// The public pricing page (/pricing, rewritten to /api/pricing). Anyone can
// compare plans here before signing in, and crawlers and agents can read the
// rates without credentials, so it renders as plain server-side HTML.
//
// Every figure comes from the installation's billing plans (core's
// plans-config through buildPublicConfig), the same terms checkout and quota
// enforcement use. Don't type a price or allowance into this file: when the
// plans change, this page changes with them.
import type { PublicConfig, PublicPlan } from "@graffiticode-app/core/profile/public-config";

/**
 * The plans a creator can buy from the console. Starter is discontinued, and
 * Platinum is sold to providers on its own page, so neither is listed here.
 */
export const PUBLIC_PLAN_IDS = ["demo", "pro", "teams"] as const;

type PricingInput = Pick<PublicConfig, "brand" | "hosts" | "billing" | "freePlan">;

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const dollars = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;

/** Always at least 2 decimals ($0.10, not $0.1); a 3rd only when significant. */
const perItem = (n: number) => `$${n.toFixed(3).replace(/0$/, "")}`;

export function publicPlans(billing: PricingInput["billing"]): Array<{ id: string; plan: PublicPlan }> {
  return PUBLIC_PLAN_IDS.filter(id => billing.plans[id]).map(id => ({ id, plan: billing.plans[id] }));
}

export function renderPricingPage(config: PricingInput): string {
  const name = esc(config.brand.name);
  const plans = publicPlans(config.billing);
  const rows = plans.map(({ id, plan }) => {
    const extra = plan.overageRatePerItem == null ? "Not offered" : perItem(plan.overageRatePerItem);
    const extraNote = plan.overageRatePerItem != null && plan.hardCap
      ? `<br><span class="note">Needs a card on file and a monthly spend cap</span>`
      : "";
    return `<tr id="plan-${esc(id)}" data-plan="${esc(id)}">
  <th scope="row">${esc(plan.displayName)}</th>
  <td data-field="monthly">${dollars(plan.basePriceMonthly)}</td>
  <td data-field="included">${plan.includedItems.toLocaleString("en-US")}</td>
  <td data-field="additional">${extra}${extraNote}</td>
</tr>`;
  }).join("\n");

  const offers = plans.map(({ plan }) => {
    const parts = [`${esc(plan.displayName)}: ${dollars(plan.basePriceMonthly)} a month for ${plan.includedItems.toLocaleString("en-US")} items`];
    if (plan.overageRatePerItem != null) parts.push(`${perItem(plan.overageRatePerItem)} for each additional item`);
    return parts.join(", ");
  }).join(". ");

  const ttl = config.freePlan.itemTtlHours;
  const tryIt = config.freePlan.enabled
    ? `<h2>Try it without an account</h2>
<p>You can create and preview items from your AI assistant without signing in. Items made that way are kept for ${ttl} hours. To keep one, save it to your account before then.</p>`
    : "";
  const consoleHost = esc(config.hosts.console.replace(/\/+$/, ""));
  const description = `Compare ${name} plans before signing in. ${offers}.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pricing · ${name}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${consoleHost}/pricing">
<style>
  body { font-family: system-ui, -apple-system, sans-serif; color: #18181b; margin: 0; line-height: 1.6; }
  main { max-width: 46rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; }
  h1 { font-size: 1.75rem; margin: 0 0 .5rem; }
  h2 { font-size: 1.125rem; margin: 2.25rem 0 .5rem; }
  p { margin: .5rem 0; color: #3f3f46; }
  .scroll { overflow-x: auto; margin-top: 1.5rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: .75rem .75rem .75rem 0; border-bottom: 1px solid #e4e4e7; vertical-align: top; }
  thead th { font-size: .8125rem; font-weight: 600; color: #52525b; }
  tbody th { font-weight: 600; }
  .note { font-size: .8125rem; color: #71717a; }
  a { color: #0369a1; }
</style>
</head>
<body>
<main>
<h1>${name} pricing</h1>
<p>Each plan has a monthly fee that includes a number of items. Items above that allowance cost the plan's rate for each additional item.</p>
<div class="scroll">
<table>
<thead><tr><th scope="col">Plan</th><th scope="col">Monthly fee</th><th scope="col">Items included each month</th><th scope="col">Each additional item</th></tr></thead>
<tbody>
<tr id="plan-free" data-plan="free">
  <th scope="row">Free</th>
  <td data-field="monthly">$0</td>
  <td data-field="included">—</td>
  <td data-field="additional">Not offered<br><span class="note">Without a subscription: view, rename, mark and publish your items and items shared with you. Creating, copying, sharing and editing items needs a paid plan.</span></td>
</tr>
${rows}
</tbody>
</table>
</div>
<h2>What counts as an item</h2>
<p>An item is one saved piece of work, such as a whole quiz, however many questions it has. You're counted once, when it's first created successfully. A failed attempt costs nothing, and opening, previewing, rendering and revising it don't count.</p>
${tryIt}
<h2>Your account</h2>
<p><a href="${consoleHost}/">Sign in</a> to choose a plan, see this month's usage, set a spend cap and manage billing.</p>
</main>
</body>
</html>
`;
}
