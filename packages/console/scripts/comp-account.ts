#!/usr/bin/env node
// Comp an account: paid access with no subscription (internal and partner
// accounts the owner names). The only writer of billing.comped; the app and
// console user APIs refuse it.
//
// Grant writes billing.comped and subscription.access = paid/comped. Revoke
// clears billing.comped and recomputes access from the account's canonical
// subscription (Free if there is none), through the console resolver.
//
// Usage:
//   npx tsx scripts/comp-account.ts --uid <uid> --grant [--note "<why>"]
//   npx tsx scripts/comp-account.ts --uid <uid> --revoke
//   npx tsx scripts/comp-account.ts --uid <uid>            # show the current decision
import { readFileSync } from "fs";
import { resolve } from "path";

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
const arg = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const uid = arg("--uid");
const grant = args.includes("--grant");
const revoke = args.includes("--revoke");
const note = arg("--note") ?? null;

async function main() {
  if (!uid || (grant && revoke)) throw new Error("usage: --uid <uid> [--grant [--note <why>] | --revoke]");
  const { readAccess } = await import("@graffiticode-app/core/lib/account-access");
  const { syncAccountFromStripe } = await import("@graffiticode-app/core/lib/subscription-sync");
  const { getFirestore } = await import("@graffiticode-app/core/utils/db/index");
  const admin = (await import("firebase-admin")).default;
  const ref = getFirestore().collection("users").doc(uid);
  if (!(await ref.get()).exists) throw new Error("no such user");
  const now = new Date().toISOString();

  if (grant) {
    await ref.set({
      billing: { comped: true, compedAt: now, compedNote: note },
      subscription: { access: { tier: "paid", reason: "comped", until: null, verifiedAt: now, subscriptionId: null } },
    }, { merge: true });
  } else if (revoke) {
    await ref.update({
      "billing.comped": admin.firestore.FieldValue.delete(),
      "billing.compedAt": admin.firestore.FieldValue.delete(),
      "billing.compedNote": admin.firestore.FieldValue.delete(),
    });
    // Recompute from the canonical subscription (no customer: Free).
    await syncAccountFromStripe(uid);
  }
  const access = await readAccess(uid);
  console.log(JSON.stringify({ tier: access.tier, reason: access.reason, until: access.until }));
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
