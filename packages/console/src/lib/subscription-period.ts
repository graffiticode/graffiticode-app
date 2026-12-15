// Which billing period the Stripe webhook stores for a subscription.
//
// Pure so it can be tested without the webhook route. The route passes in the
// plan resolver (priceIdToPlan) and the legacy price id from env.

export interface SubscriptionPeriodInput {
  eventType: string;
  /** The Stripe subscription object, as the webhook received it. */
  subscription: any;
  /** Maps a price id to a plan id (priceIdToPlan); undefined when it doesn't map. */
  planOf: (priceId: string | undefined) => string | undefined;
  /** The configured legacy $0 Bronze price id (STRIPE_FREE_MONTHLY_PRICE_ID). */
  legacyFreePriceId: string | undefined;
  now?: Date;
}

export interface SubscriptionPeriod {
  /** The item whose price resolved the plan: the flat base, never the metered item. */
  baseItem: any | undefined;
  /** True only for a new subscription on the legacy $0 Bronze price. */
  anchorsFirstPeriod: boolean;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
}

const iso = (seconds: unknown) =>
  typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null;

export function subscriptionPeriod(input: SubscriptionPeriodInput): SubscriptionPeriod {
  const { eventType, subscription, planOf, legacyFreePriceId } = input;
  const items: any[] = subscription?.items?.data ?? [];
  const baseItem = items.find((it) => planOf(it?.price?.id));

  // FIRST-PERIOD ANCHORING applies only to the legacy $0 enrollment, and the
  // configured price id is the sole test for it. That Checkout pinned Stripe's
  // cycle to the 1st (billing_cycle_anchor_config), and the items the customer
  // created free earlier that month must keep counting against the same bucket,
  // or enrolling at item 25 would grant 25 more for free. A paid Bronze
  // subscription is not anchored at Checkout, so its first period is Stripe's
  // own: storing the 1st would stretch the gate's window to almost two months
  // and count free pre-signup items as paid overage the invoice never bills.
  const anchorsFirstPeriod =
    eventType === 'customer.subscription.created' &&
    !!legacyFreePriceId &&
    baseItem?.price?.id === legacyFreePriceId;

  // current_period_start/end moved from the Subscription to its items in
  // 2025-03-31.basil. Read the top-level field (older payloads), else the base
  // item's, so the period is the plan's own and not the metered item's.
  const start = subscription?.current_period_start ?? baseItem?.current_period_start;
  const end = subscription?.current_period_end ?? baseItem?.current_period_end;

  let currentPeriodStart = iso(start);
  if (anchorsFirstPeriod) {
    const now = input.now ?? new Date();
    currentPeriodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  }
  return { baseItem, anchorsFirstPeriod, currentPeriodStart, currentPeriodEnd: iso(end) };
}

/**
 * The spend cap a new Bronze subscription starts with: the dollars the customer
 * chose at Checkout (subscription metadata overageLimitUsd) when that is a
 * positive number, otherwise the plan's default. Null when it can't be
 * converted to items.
 */
export function bronzeCreatedCap(
  capUsdRaw: unknown,
  plan: string,
  deps: {
    defaultOverageCapUsd: (plan: string) => number | null;
    overageDollarsToItems: (plan: string, usd: number) => number | null;
  },
): { overageLimitUsd: number; overageLimitItems: number } | null {
  const requested = Number(capUsdRaw);
  const usd = capUsdRaw != null && capUsdRaw !== '' && Number.isFinite(requested) && requested > 0
    ? requested
    : deps.defaultOverageCapUsd(plan);
  const items = usd != null ? deps.overageDollarsToItems(plan, usd) : null;
  return usd != null && items != null ? { overageLimitUsd: usd, overageLimitItems: items } : null;
}
