/**
 * The console's resolver: read the customer's subscriptions from Stripe, choose
 * the canonical one, and store it with the access decision (account-access.ts).
 *
 * Every writer of `users/{uid}.subscription` goes through here (webhook,
 * cancel, resume, quick-subscribe, Checkout, billing-reconcile, the item-create
 * repair), so the cache always carries `basePriceId` and `access`, and a
 * cancellation has one representation: Stripe's status plus
 * `cancelAtPeriodEnd` and `cancelAt`.
 *
 * It reads Stripe's current state instead of applying an event's payload, so
 * duplicate and reordered webhook deliveries converge on the same answer; a
 * write based on an older Stripe read than the one stored is dropped
 * (`stripeReadAt`).
 */
import Stripe from "stripe";
import admin, { getFirestore } from "../utils/db/index.js";
import { DEFAULT_PLAN, STRIPE_API_VERSION, includedItemsFor, priceIdToPlan } from "./plans-config.js";
import { subscriptionPeriodEnd, subscriptionPeriodStart } from "./stripe-helpers.js";
import { chooseCanonical, computeAccess, entitles, type StoredAccess, type SubLike } from "./account-access.js";

/** The Stripe calls this needs (a test passes a fake). */
// The store this module writes: the installation's Firestore, or (in tests
// only) an in-memory stand-in, so no test can reach a real project.
type Store = { db: any; FieldValue: any };
const defaultStore = (): Store => ({ db: getFirestore(), FieldValue: admin.firestore.FieldValue });
let storeOf: () => Store = defaultStore;
/** Tests only: replace the store; pass null to restore the default. */
export function setSyncStoreForTests(store: Store | null): void {
  storeOf = store ? () => store : defaultStore;
}

export interface SyncStripe {
  subscriptions: {
    list(params: any): Promise<{ data: any[]; has_more?: boolean }>;
    cancel(id: string, params?: any): Promise<any>;
  };
}

let defaultStripe: Stripe | null | undefined;
export function stripeFromEnv(): Stripe | null {
  if (defaultStripe !== undefined) return defaultStripe;
  defaultStripe = process.env.STRIPE_SECRET_KEY
    ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION })
    : null;
  return defaultStripe;
}

/** The subscription's flat (non-metered) price: the one that names the plan. */
export function basePriceIdOf(sub: any): string | null {
  const items = (sub?.items?.data ?? []) as any[];
  const base = items.find((it) => it?.price?.recurring?.usage_type !== "metered") ?? items[0];
  return base?.price?.id ?? null;
}

export function subLikeOf(sub: any): SubLike {
  return {
    id: sub.id,
    status: sub.status,
    created: sub.created ?? null,
    basePriceId: basePriceIdOf(sub),
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    cancelAt: sub.cancel_at ?? null,
    currentPeriodEnd: subscriptionPeriodEnd(sub) ?? null,
  };
}

const iso = (sec: number | null | undefined) => (sec ? new Date(sec * 1000).toISOString() : null);

export interface SyncResult {
  access: StoredAccess;
  subscriptionId: string | null;
  written: boolean;
}

/**
 * Resolve one account from Stripe and store the result. Throws when Stripe
 * can't be read (callers that must not fail keep the stored decision).
 */
export async function syncAccountFromStripe(uid: string, { stripe = stripeFromEnv(), now = () => new Date() }: { stripe?: SyncStripe | null; now?: () => Date } = {}): Promise<SyncResult> {
  const { db, FieldValue } = storeOf();
  const ref = db.collection("users").doc(uid);
  // Fence: each sync of an account takes the next number before it reads
  // Stripe, and writes only if no sync that started after it has written.
  // A slow response from an earlier read (paid, before a cancellation) can
  // then never overwrite a later one (canceled), whatever order the responses
  // arrive in. Every change to the subscription triggers a sync that starts
  // after it, so the last sync to start sees the final state.
  const { fence, first } = await db.runTransaction(async (tx: any) => {
    const data = (await tx.get(ref)).data() ?? {};
    const next = Number(data.subscription?.syncFence ?? 0) + 1;
    tx.update(ref, { "subscription.syncFence": next }); // a missing user fails, as before
    return { fence: next, first: data };
  });
  const customerId: string | null = first.stripeCustomerId ?? null;
  // When this sync started reading (recorded, not compared).
  const readAt = now();

  let raw: any[] = [];
  if (customerId) {
    if (!stripe) throw new Error("Stripe is not configured here");
    const listed = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100, expand: ["data.items.data.price"] });
    raw = listed.data;
  }
  const byId = new Map(raw.map((s) => [s.id, s]));
  const subs = raw.map(subLikeOf);

  const result = await db.runTransaction(async (tx: any) => {
    const data = (await tx.get(ref)).data() ?? {};
    const prev = data.subscription ?? {};
    if (Number(prev.syncWritten ?? 0) > fence) {
      // A sync that started reading Stripe after this one has already written.
      return { access: prev.access as StoredAccess, subscriptionId: prev.stripeSubscriptionId ?? null, written: false, supersede: [] as string[] };
    }
    const { canonical, supersede } = chooseCanonical(subs, prev.stripeSubscriptionId ?? null);
    const access = computeAccess({ uid, comped: data.billing?.comped === true, sub: canonical, previous: prev.access ?? null, now: readAt });
    const u: Record<string, any> = {
      "subscription.access": access,
      "subscription.stripeReadAt": readAt.toISOString(),
      "subscription.syncWritten": fence,
    };
    if (canonical) {
      const s = byId.get(canonical.id);
      const plan = priceIdToPlan(canonical.basePriceId);
      // An unmappable price never rewrites the plan (that would downgrade a
      // payer on a misconfigured env); access already says Free, loudly.
      if (plan) {
        u["subscription.plan"] = plan;
        u["subscription.units"] = includedItemsFor(plan);
      }
      u["subscription.status"] = canonical.status;
      u["subscription.stripeSubscriptionId"] = canonical.id;
      u["subscription.basePriceId"] = canonical.basePriceId;
      u["subscription.currentPeriodStart"] = iso(subscriptionPeriodStart(s));
      u["subscription.currentPeriodEnd"] = iso(subscriptionPeriodEnd(s));
      u["subscription.cancelAtPeriodEnd"] = Boolean(canonical.cancelAtPeriodEnd);
      u["subscription.cancelAt"] = iso(canonical.cancelAt);
      if (prev.stripeSubscriptionId && prev.stripeSubscriptionId !== canonical.id) {
        u["subscription.supersededSubscriptionId"] = prev.stripeSubscriptionId;
      }
    } else if (prev.stripeSubscriptionId || prev.status) {
      u["subscription.status"] = "canceled";
      u["subscription.plan"] = DEFAULT_PLAN;
      u["subscription.units"] = includedItemsFor(DEFAULT_PLAN);
      u["subscription.stripeSubscriptionId"] = null;
      u["subscription.basePriceId"] = null;
      u["subscription.cancelAtPeriodEnd"] = false;
      u["subscription.cancelAt"] = null;
      if (prev.status !== "canceled") u["subscription.canceledAt"] = readAt.toISOString();
    }
    if (supersede.length) {
      // Recorded in the same write as the takeover, so a crash after this
      // commit still leaves the cancellation to do (runPendingCancellations).
      u["billing.pendingCancellations"] = FieldValue.arrayUnion(...supersede);
      // What billing-reconcile queries to find accounts with work left.
      u["billing.pendingCancellationsAt"] = readAt.toISOString();
    }
    tx.update(ref, u);
    return { access, subscriptionId: canonical?.id ?? null, written: true, supersede };
  });

  if (stripe && customerId) await runPendingCancellations(uid, { stripe });
  return { access: result.access, subscriptionId: result.subscriptionId, written: result.written };
}

/**
 * Cancel the subscriptions a takeover left behind (legacy $0 Bronze). Each id
 * leaves the list only once Stripe confirms it is cancelled (an already
 * cancelled or missing one counts); a failure stays for the next pass
 * (billing-reconcile runs this for every account that has any).
 */
export async function runPendingCancellations(uid: string, { stripe = stripeFromEnv() }: { stripe?: SyncStripe | null } = {}): Promise<{ cancelled: string[]; failed: string[] }> {
  const { db, FieldValue } = storeOf();
  const ref = db.collection("users").doc(uid);
  const pending: string[] = (await ref.get()).data()?.billing?.pendingCancellations ?? [];
  const cancelled: string[] = [];
  const failed: string[] = [];
  if (!stripe) return { cancelled, failed: pending };
  for (const id of pending) {
    try {
      await stripe.subscriptions.cancel(id, { prorate: false });
      cancelled.push(id);
    } catch (err: any) {
      const gone = err?.code === "resource_missing" || /already been canceled|canceled subscription/i.test(err?.message ?? "");
      if (gone) cancelled.push(id);
      else {
        failed.push(id);
        console.error(`[subscription-sync] could not cancel superseded subscription ${id}: ${err?.message ?? err}`);
      }
    }
  }
  if (cancelled.length) {
    // Remove what was cancelled against the list as it is now, in a
    // transaction: another takeover may have queued an id since the read
    // above, and the marker that schedules the retry must stay while any id
    // remains.
    await db.runTransaction(async (tx: any) => {
      const now: string[] = (await tx.get(ref)).data()?.billing?.pendingCancellations ?? [];
      const remaining = now.filter((id) => !cancelled.includes(id));
      const u: Record<string, any> = { "billing.pendingCancellations": FieldValue.arrayRemove(...cancelled) };
      if (!remaining.length) u["billing.pendingCancellationsAt"] = FieldValue.delete();
      tx.update(ref, u);
    });
  }
  return { cancelled, failed };
}

/**
 * A new Stripe customer starts Free: written where the console creates the
 * customer, before any payment. Paid is written only from a verified
 * subscription. No-op when a decision is already stored.
 */
export async function initFreeAccess(uid: string, now = new Date()): Promise<void> {
  const { db } = storeOf();
  const ref = db.collection("users").doc(uid);
  await db.runTransaction(async (tx: any) => {
    const data = (await tx.get(ref)).data();
    if (data?.subscription?.access) return;
    const access: StoredAccess = { tier: "free", reason: "no_subscription", until: null, verifiedAt: now.toISOString(), subscriptionId: null };
    tx.set(ref, { subscription: { access } }, { merge: true });
  });
}

/** Whether a stored decision should be checked against Stripe again. */
export function needsRevalidation(subscription: any, now = Date.now()): boolean {
  const access = subscription?.access as StoredAccess | undefined;
  if (!access || !("basePriceId" in (subscription ?? {}))) return true;
  if (access.until && Date.parse(access.until) <= now) return true;
  const age = access.verifiedAt ? now - Date.parse(access.verifiedAt) : Infinity;
  // Not active (past_due, a legacy $0 or cancelled account that may have just
  // bought): look again, at most every ten minutes.
  if (subscription.status && subscription.status !== "active" && age > 10 * 60 * 1000) return true;
  return age > 24 * 60 * 60 * 1000;
}

export { entitles };

/**
 * One bounded pass of access upkeep, run by billing-reconcile (every five
 * minutes) and by the backfill script:
 *  - paid decisions whose `until` has passed (a missed renewal or deletion);
 *  - decisions not verified for 24 h;
 *  - Stripe-linked accounts with no decision at all (discovery: walks every
 *    account with a stripeCustomerId, a page per run, from a stored cursor);
 *  - superseded subscriptions still to cancel.
 * Each account is synced at most once per pass; failures are logged and left
 * for the next pass.
 */
export async function reconcileAccess({ now = new Date(), limit = 50, stripe = stripeFromEnv() }: { now?: Date; limit?: number; stripe?: SyncStripe | null } = {}) {
  const { db } = storeOf();
  const users = db.collection("users");
  const seen = new Set<string>();
  const out = { synced: 0, failed: 0, discovered: 0, cancellations: 0 };
  const sync = async (uid: string) => {
    if (seen.has(uid)) return;
    seen.add(uid);
    try {
      await syncAccountFromStripe(uid, { stripe, now: () => new Date() });
      out.synced++;
    } catch (err: any) {
      out.failed++;
      console.error(`[access-reconcile] sync failed: ${err?.message ?? err}`);
    }
  };
  const nowIso = now.toISOString();

  const expired = await users.where("subscription.access.until", "<=", nowIso).orderBy("subscription.access.until").limit(limit).get();
  for (const d of expired.docs) if (d.data()?.subscription?.access?.tier === "paid") await sync(d.id);

  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const unverified = await users.where("subscription.access.verifiedAt", "<", dayAgo).orderBy("subscription.access.verifiedAt").limit(limit).get();
  for (const d of unverified.docs) await sync(d.id);

  const cursorRef = db.collection("billing_jobs").doc("access-discovery");
  const cursor: string | null = (await cursorRef.get()).data()?.cursor ?? null;
  let q = users.where("stripeCustomerId", ">", "").orderBy("stripeCustomerId").limit(limit * 2);
  if (cursor) q = q.startAfter(cursor);
  const page = await q.get();
  for (const d of page.docs) {
    if (!d.data()?.subscription?.access) {
      out.discovered++;
      await sync(d.id);
    }
  }
  const last = page.docs[page.docs.length - 1];
  await cursorRef.set({ cursor: page.docs.length < limit * 2 || !last ? null : last.data().stripeCustomerId, at: nowIso }, { merge: true });

  const pending = await users.where("billing.pendingCancellationsAt", "<=", nowIso).limit(limit).get();
  for (const d of pending.docs) {
    const r = await runPendingCancellations(d.id, { stripe });
    out.cancellations += r.cancelled.length;
  }
  return out;
}
