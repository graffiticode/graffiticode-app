/**
 * Whether an account may author: paid, or Free (read-only).
 *
 * Only the console talks to Stripe. It computes the decision and stores it on
 * the user doc as `subscription.access` (subscription-sync.ts); every service
 * (console, MCP, OpenAPI) reads that stored decision here. MCP and OpenAPI
 * hold no Stripe key or price ids.
 *
 * Precedence:
 *   1. the anonymous trial (auth.freePlan) is outside this rule (its own limits);
 *   2. system uids are paid;
 *   3. a comped account is paid;
 *   4. a canonical subscription on a configured paid price, in a paid status, is paid;
 *   5. everything else is Free.
 */
import { getFirestore } from "../utils/db/index.js";
import { isPaidBasePrice, isPaidStatus, normalizeStatus } from "./plans-config.js";

export type AccessTier = "paid" | "free";
export type AccessReason =
  | "system" | "comped" | "subscription" | "payment_failed"
  | "no_subscription" | "canceled" | "legacy_free" | "unknown_price" | "inactive" | "stale";

export interface StoredAccess {
  tier: AccessTier;
  reason: AccessReason;
  /** When paid access next needs Stripe's word: the cancellation date, else the period end. */
  until: string | null;
  /** When the account became Free after being paid. */
  since?: string | null;
  verifiedAt: string;
  subscriptionId: string | null;
}

/** A Stripe subscription, reduced to what the decision reads. */
export interface SubLike {
  id: string;
  status: string;
  created?: number | null;
  basePriceId: string | null;
  cancelAtPeriodEnd?: boolean | null;
  cancelAt?: number | null;
  currentPeriodEnd?: number | null;
}

/** How long past `until` a stored paid decision is still honoured unverified. */
export const STALE_GRACE_MS = 60 * 60 * 1000;

/** System accounts: always paid, with no stored record needed. */
export function systemUids(): string[] {
  return [
    process.env.FREE_PLAN_UID,
    process.env.EVAL_UID,
    process.env.VERIFICATION_UID,
    process.env.GC_API_KEY_UID,
    process.env.CANARY_UID,
  ].filter((u): u is string => Boolean(u));
}

export function isSystemUid(uid: string | null | undefined): boolean {
  return Boolean(uid) && systemUids().includes(uid as string);
}

/** A subscription that grants paid access on its own. */
export function entitles(sub: SubLike | null | undefined): boolean {
  return Boolean(sub) && isPaidBasePrice(sub!.basePriceId) && isPaidStatus(sub!.status);
}

const LIVE = new Set(["active", "trialing", "past_due", "unpaid"]);
const legacyPrice = () => process.env.STRIPE_FREE_MONTHLY_PRICE_ID || null;
export function isLegacyFree(sub: SubLike): boolean {
  const legacy = legacyPrice();
  return Boolean(legacy) && sub.basePriceId === legacy;
}

/**
 * Which subscription owns the account's entitlement, given every subscription
 * the customer has and the one stored as canonical.
 *
 * - A canonical that still entitles (paid price, paid status, including
 *   past_due/unpaid) is never replaced.
 * - Otherwise an entitling active/trialing subscription takes over, whatever
 *   the canonical's state (absent, canceled, incomplete, incomplete_expired,
 *   paused, legacy $0, unknown price). Without one, any entitling subscription
 *   (a past_due one found when the cache was lost).
 * - With none that entitles, the stored canonical stays (it explains the Free
 *   state), else the newest subscription that isn't canceled.
 *
 * `supersede`: live legacy $0 subscriptions left behind by a paid takeover,
 * to be cancelled.
 */
export function chooseCanonical(subs: SubLike[], storedId: string | null | undefined): { canonical: SubLike | null; supersede: string[] } {
  const newest = (xs: SubLike[]) => [...xs].sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0] ?? null;
  const stored = storedId ? subs.find((s) => s.id === storedId) ?? null : null;
  let canonical: SubLike | null;
  if (stored && entitles(stored)) canonical = stored;
  else {
    const entitled = subs.filter(entitles);
    canonical = newest(entitled.filter((s) => s.status === "active" || s.status === "trialing"))
      ?? newest(entitled)
      ?? stored
      ?? newest(subs.filter((s) => s.status !== "canceled" && s.status !== "incomplete_expired"));
  }
  const supersede = canonical && entitles(canonical)
    ? subs.filter((s) => s.id !== canonical!.id && LIVE.has(s.status) && isLegacyFree(s)).map((s) => s.id)
    : [];
  return { canonical, supersede };
}

const iso = (sec: number | null | undefined) => (sec ? new Date(sec * 1000).toISOString() : null);

/** The decision for one account, from its canonical subscription. */
export function computeAccess({ uid, comped, sub, previous, now = new Date() }: {
  uid: string;
  comped?: boolean;
  sub: SubLike | null;
  previous?: StoredAccess | null;
  now?: Date;
}): StoredAccess {
  const verifiedAt = now.toISOString();
  const base = { verifiedAt, subscriptionId: sub?.id ?? null };
  if (isSystemUid(uid)) return { ...base, tier: "paid", reason: "system", until: null };
  if (comped) return { ...base, tier: "paid", reason: "comped", until: null };
  if (sub && entitles(sub)) {
    const status = normalizeStatus(sub.status);
    return {
      ...base,
      tier: "paid",
      reason: status === "past_due" || status === "unpaid" ? "payment_failed" : "subscription",
      until: iso(sub.cancelAt) ?? iso(sub.currentPeriodEnd),
    };
  }
  const since = previous?.tier === "paid" ? verifiedAt : previous?.since ?? null;
  let reason: AccessReason;
  if (!sub) reason = previous?.tier === "paid" || previous?.reason === "canceled" ? "canceled" : "no_subscription";
  else if (sub.status === "canceled") reason = "canceled";
  else if (isLegacyFree(sub)) reason = "legacy_free";
  else if (isPaidStatus(sub.status) && !isPaidBasePrice(sub.basePriceId)) {
    // A live subscription on a price this service doesn't know: almost always a
    // missing STRIPE_*_PRICE_ID here. Free, loudly.
    console.error(`[account-access] subscription ${sub.id} is ${sub.status} on unknown price ${sub.basePriceId}: Free until the price env is set`);
    reason = "unknown_price";
  } else reason = "inactive";
  return { ...base, tier: "free", reason, until: null, since };
}

// --- reading the stored decision -------------------------------------------

export type AccessVerifier = (uid: string) => Promise<StoredAccess>;
let verifier: AccessVerifier | null = null;

/**
 * How an account with no stored decision gets one. The console registers its
 * Stripe resolver; MCP and OpenAPI register a call to the console's
 * /api/internal/verify-access (verifyAccessViaConsole).
 */
export function setAccessVerifier(fn: AccessVerifier | null): void {
  verifier = fn;
}

export class AccessUnverifiedError extends Error {
  readonly code = "access_unverified";
  readonly status = 503;
  readonly extensions = {
    code: "access_unverified",
    version: 1,
    category: "unavailable",
    recovery: { action: "retry-same-key", operation: null },
  };
  constructor(message = "Your plan couldn't be checked just now. Try again shortly.") {
    super(message);
    this.name = "AccessUnverifiedError";
  }
}

/**
 * The account's access, as stored. Never grants paid access on a guess:
 * - a stored paid decision past its `until` by more than STALE_GRACE_MS reads
 *   as Free (`stale`) until the console revalidates it;
 * - an account with no stored decision and no Stripe customer is Free;
 * - one with a Stripe customer (which exists before any payment) is verified
 *   by the console; if that can't be done, AccessUnverifiedError (503).
 */
export async function readAccess(uid: string, { now = Date.now(), userData }: { now?: number; userData?: any } = {}): Promise<StoredAccess> {
  const nowIso = new Date(now).toISOString();
  if (isSystemUid(uid)) return { tier: "paid", reason: "system", until: null, verifiedAt: nowIso, subscriptionId: null };
  const data = userData ?? (await getFirestore().collection("users").doc(uid).get()).data();
  if (data?.billing?.comped === true) return { tier: "paid", reason: "comped", until: null, verifiedAt: nowIso, subscriptionId: null };
  const stored = data?.subscription?.access as StoredAccess | undefined;
  if (stored?.tier === "paid" || stored?.tier === "free") {
    if (stored.tier === "paid" && stored.reason !== "comped" && stored.until && now - Date.parse(stored.until) > STALE_GRACE_MS) {
      return { ...stored, tier: "free", reason: "stale" };
    }
    return stored;
  }
  if (!data?.stripeCustomerId) {
    return { tier: "free", reason: "no_subscription", until: null, verifiedAt: nowIso, subscriptionId: null };
  }
  if (!verifier) throw new AccessUnverifiedError();
  try {
    return await verifier(uid);
  } catch (err: any) {
    if (err instanceof AccessUnverifiedError) throw err;
    console.error(`[account-access] verify failed for an account with no stored access: ${err?.message ?? err}`);
    throw new AccessUnverifiedError();
  }
}

/**
 * The verifier MCP and OpenAPI use: ask the console, which holds Stripe. A
 * 3 s budget; any failure is AccessUnverifiedError, and billing-reconcile
 * resolves the account on its next pass (it discovers Stripe-linked accounts
 * with no stored access).
 */
export function verifyAccessViaConsole({ url = process.env.CONSOLE_INTERNAL_URL, key = process.env.INTERNAL_API_KEY, timeoutMs = 3000 }: { url?: string; key?: string; timeoutMs?: number } = {}): AccessVerifier {
  return async (uid: string) => {
    if (!url || !key) throw new AccessUnverifiedError();
    const resp = await fetch(new URL("/api/internal/verify-access", url), {
      method: "POST",
      headers: { "content-type": "application/json", "X-Internal-API-Key": key },
      body: JSON.stringify({ uid }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) throw new AccessUnverifiedError();
    const body = await resp.json().catch(() => null) as { access?: StoredAccess } | null;
    const access = body?.access;
    if (!access || (access.tier !== "paid" && access.tier !== "free")) throw new AccessUnverifiedError();
    return access;
  };
}

/** Whether Free accounts are refused. Off: access is written and read, nothing is refused. */
export function freePlanEnforced(): boolean {
  return process.env.FREE_PLAN_ENFORCEMENT === "on";
}
