#!/usr/bin/env node
// Free plan rollout, steps 5 and 6: store the access decision
// (users/{uid}.subscription.access) for every Stripe-linked account, then check
// coverage before enforcement is turned on.
//
// Every account with a stripeCustomerId is covered, with or without a cached
// subscription. Writes go through the console's resolver (syncAccountFromStripe),
// the same code the webhook runs, so a backfilled decision is what the webhook
// would have written.
//
// Run with the LIVE key against production (live customers don't resolve under a
// test key). Prints counts and hashed uids only, never customer or card details.
//
// Usage:
//   npx tsx scripts/backfill-access.ts                 # dry run: what would be stored
//   npx tsx scripts/backfill-access.ts --apply         # store it
//   npx tsx scripts/backfill-access.ts --coverage      # verify: no Stripe-linked account without a
//                                                      # decision; every live paid subscription is paid
//   npx tsx scripts/backfill-access.ts --uid <uid> [--apply]
import { readFileSync } from "fs";
import { resolve } from "path";
import Stripe from "stripe";

try {
  for (const line of readFileSync(resolve(process.cwd(), ".env.local"), "utf-8").split("\n")) {
    const m = line.match(/^\s*([^#=]+?)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch {}
delete process.env.FIRESTORE_EMULATOR_HOST;
delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
process.env.GOOGLE_CLOUD_PROJECT ||= "graffiticode-app";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const coverage = args.includes("--coverage");
const oneUid = args.includes("--uid") ? args[args.indexOf("--uid") + 1] : null;

async function main() {
  const { STRIPE_API_VERSION, missingPaidPriceEnvs } = await import("@graffiticode-app/core/lib/plans-config");
  const { chooseCanonical, computeAccess } = await import("@graffiticode-app/core/lib/account-access");
  const { subLikeOf, syncAccountFromStripe } = await import("@graffiticode-app/core/lib/subscription-sync");
  const { hashUid } = await import("@graffiticode-app/core/lib/funnel-events");
  const { getFirestore } = await import("@graffiticode-app/core/utils/db/index");

  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY not set");
  const missing = missingPaidPriceEnvs();
  if (missing.length) throw new Error(`paid price envs not set: ${missing.join(", ")} (every paid subscription would read as Free)`);
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
  const users = getFirestore().collection("users");

  if (coverage) {
    let linked = 0;
    const without: string[] = [];
    const byCustomer = new Map<string, { uid: string; access: any }>();
    let last: string | null = null;
    for (;;) {
      let q = users.where("stripeCustomerId", ">", "").orderBy("stripeCustomerId").limit(500);
      if (last) q = q.startAfter(last);
      const page = await q.get();
      for (const d of page.docs) {
        linked++;
        const data = d.data();
        byCustomer.set(data.stripeCustomerId, { uid: d.id, access: data.subscription?.access ?? null });
        if (!data.subscription?.access) without.push(hashUid(d.id));
      }
      if (page.docs.length < 500) break;
      last = page.docs[page.docs.length - 1].data().stripeCustomerId;
    }
    const notPaid: string[] = [];
    let livePaid = 0;
    for (const status of ["active", "trialing", "past_due", "unpaid"] as const) {
      for await (const sub of stripe.subscriptions.list({ status, limit: 100 })) {
        const s = subLikeOf(sub);
        if (computeAccess({ uid: "-", sub: s }).tier !== "paid") continue;
        livePaid++;
        const owner = byCustomer.get(String(sub.customer));
        if (!owner || owner.access?.tier !== "paid") notPaid.push(owner ? hashUid(owner.uid) : `customer-without-user`);
      }
    }
    console.log(JSON.stringify({ linked, withoutAccess: without.length, livePaidSubscriptions: livePaid, livePaidNotStoredPaid: notPaid.length }));
    if (without.length) console.log("without access:", without.slice(0, 20).join(" "));
    if (notPaid.length) console.log("paid in Stripe, not stored paid:", notPaid.slice(0, 20).join(" "));
    process.exit(without.length || notPaid.length ? 2 : 0);
  }

  const uids: string[] = [];
  if (oneUid) uids.push(oneUid);
  else {
    let last: string | null = null;
    for (;;) {
      let q = users.where("stripeCustomerId", ">", "").orderBy("stripeCustomerId").limit(500);
      if (last) q = q.startAfter(last);
      const page = await q.get();
      uids.push(...page.docs.map((d) => d.id));
      if (page.docs.length < 500) break;
      last = page.docs[page.docs.length - 1].data().stripeCustomerId;
    }
  }

  const tally: Record<string, number> = {};
  let failed = 0;
  for (const uid of uids) {
    try {
      let access;
      if (apply) access = (await syncAccountFromStripe(uid, { stripe })).access;
      else {
        const data = (await users.doc(uid).get()).data() ?? {};
        const listed = data.stripeCustomerId
          ? (await stripe.subscriptions.list({ customer: data.stripeCustomerId, status: "all", limit: 100 })).data
          : [];
        const { canonical } = chooseCanonical(listed.map(subLikeOf), data.subscription?.stripeSubscriptionId ?? null);
        access = computeAccess({ uid, comped: data.billing?.comped === true, sub: canonical, previous: data.subscription?.access ?? null });
      }
      const k = `${access.tier}/${access.reason}`;
      tally[k] = (tally[k] ?? 0) + 1;
    } catch (err: any) {
      failed++;
      console.error(`${hashUid(uid)}: ${err?.message ?? err}`);
    }
  }
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", accounts: uids.length, failed, decisions: tally }));
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
