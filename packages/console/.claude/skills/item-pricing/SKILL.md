---
name: item-pricing
description: Item-based pricing and metering — plan tiers, where items are counted vs gated, Stripe v22 specifics, and provisioning/migration scripts. Read before touching billing, plans-config, usage-service, item-metering, or Stripe code.
---

# Item-based pricing & metering

Full reference: `docs/item-based-pricing.md`.

Billing meters **successful items created per month** (a create request that returns a compiled, valid artifact) — iteration, reads, and compiles are free. The single source of truth is `src/lib/plans-config.ts` (`PLANS`): tiers are Bronze (`demo`, $10/mo, 25 items, $0.40/item over), Silver (`pro`, $100, 500, $0.20/item over), Gold (`teams`, $1,000, 10,000, $0.10), Platinum (`platinum`, $10,000, 200,000, $0.05). Internal plan ids are kept stable; only display names/numbers changed (Bronze was "Free", then a $0 pay-as-you-go base, and is $10/mo since 2026-12-15; `starter` is discontinued). **Everything imports allowances/rates/price-id mappings from `plans-config.ts`** — never hardcode them (this replaced ~6 duplicated maps). Billing model = flat base billed **in advance** + **Stripe metered overage** billed in arrears on the next invoice (one clean monthly invoice).

## Counting

`recordBillableItem()` in `resolvers.ts` fires once per distinct item at its first successful compile — from `createItem` success and from `updateItem`'s no-taskId→first-taskId transition (async console/MCP creates whose artifact the worker fills in). Idempotent via a `billed` flag on the item doc (transaction). Excludes revisions (taskId→taskId) and share/claim copies. **Anonymous free-plan items are COUNTED but never INVOICED** — they run the `usage` write and `currentMonthTotal` increment (which is what makes the trial account's own plan allowance serve as the trial's budget) and then return *before* the Stripe meter report. It writes a `type:'item_created'` usage record (`units:1`), increments `usage/{uid}.currentMonthTotal`, and reports a Stripe meter event (`src/lib/item-metering.ts`, event `item_created`) for paid tiers. `logCompile` and the generation token meter now write `units:0` (kept for cost telemetry, never billed).

## Gating

`checkItemCreateAllowed()` (`src/lib/usage-service.ts`, renamed from `checkCompileAllowed`) runs at `createItem`/`startCodeGeneration` entry (not inside `generateCode` — edits are free). Hard-capped = hard block at included; metered = allowed up to an optional customer **overage spend cap** (`subscription.overageLimitItems`, set in dollars via `POST /api/payments/overage-limit`, enforced by us so Stripe never bills past it), else unlimited. A **new** paid subscription defaults its cap to the monthly base fee (`defaultOverageCapFor`, written by the `subscription.created` webhook and `quick-subscribe`'s create branch) only when the account has never had a cap — `null` means an explicit "no cap". Bronze enrollment defaults to the plan's `defaultCapUsd` ($10) when the client sends none.

**Bronze is $10/mo on its own price, and the legacy $0 price still resolves.** The base price is `gc_bronze_monthly` / `STRIPE_BRONZE_MONTHLY_PRICE_ID`; `priceIdToPlan` also maps the legacy $0 `STRIPE_FREE_MONTHLY_PRICE_ID` to `demo` (keep it set), and `stripeBasePriceId('demo')` never returns it. Unsubscribed accounts (no `subscription.stripeSubscriptionId`) keep the 25-item hard cap for now — requiring a subscription to create or claim is planned follow-up work. Branch on `isHardCappedFor(plan, subscription)`, never bare `isHardCapped(plan)`. **First-period anchoring applies only to the legacy $0 price**: the webhook's `subscriptionPeriod()` (`src/lib/subscription-period.ts`) anchors a `customer.subscription.created` to the calendar month only when the base item's price id is the configured legacy id, and otherwise stores Stripe's period from the base item. The Checkout spend cap (else $10) is applied to every new Bronze subscription, independently. `scripts/verify-item-invoice.ts` checks the renewal invoice's actual total ($10 at 25 items, $12 at 30) and exits 1 on a mismatch. See `docs/item-based-pricing.md`.

**Downgrades apply immediately and keep the old allowance until period end** (`preservedAllocation`/`preservedUntil`, read through `effectiveIncludedItems`, which can only raise the allowance). No proration, no refund, no carry-over. Paid→paid goes through `quick-subscribe.ts`; paid→Bronze is an immediate cancel in `cancel-subscription.ts`, which also un-enrolls pay-as-you-go. Details: `docs/item-based-pricing.md` § Downgrades.

## Stripe

Upgraded to SDK **v22** (`apiVersion` centralized as `STRIPE_API_VERSION`; `current_period_*` moved onto subscription items — use `src/lib/stripe-helpers.ts`). Paid subscriptions carry the flat base price **plus** a metered price line item (`create-checkout-session.ts`). The prepaid-overage subsystem (block purchase, auto top-up, `overageUnits`) was **removed**.

## Provisioning / migration scripts

`npx tsx scripts/setup-item-pricing.ts [--dry-run]` (creates the Billing Meter, metered prices, and Platinum base prices; prints env vars) and `scripts/migrate-to-item-pricing.ts [--apply]` (attaches metered price to existing paid subs; straggler `starter`→Silver). New env vars: `STRIPE_PLATINUM_MONTHLY_PRICE_ID`, `STRIPE_PLATINUM_ANNUAL_PRICE_ID`, `STRIPE_PRO_METER_PRICE_ID`, `STRIPE_TEAMS_METER_PRICE_ID`, `STRIPE_PLATINUM_METER_PRICE_ID`. (`scripts/revenue-vs-cost.ts` predates item pricing — its revenue figures need rework.)
