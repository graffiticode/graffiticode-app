// The console holds Stripe, so it answers for an account with no stored access
// decision by resolving it (subscription-sync.ts). Registered once per server
// process by withInstallation; MCP and OpenAPI register a call to
// /api/internal/verify-access instead.
import { freePlanEnforced, readAccess, setAccessVerifier, type StoredAccess } from "@graffiticode-app/core/lib/account-access";
import { needsRevalidation, syncAccountFromStripe } from "@graffiticode-app/core/lib/subscription-sync";
import { getFirestore } from "@graffiticode-app/core/utils/db/index";

let registered = false;
export function registerConsoleAccessVerifier(): void {
  if (registered) return;
  registered = true;
  setAccessVerifier(async (uid) => (await syncAccountFromStripe(uid)).access);
}

/**
 * The account's access for the console's own pages: revalidated against
 * Stripe when the stored decision may be stale, then read. Null when it can't
 * be determined (the pages then show no plan badge rather than a wrong one).
 */
export type ConsoleAccess = StoredAccess & { enforced: boolean };

export async function currentAccess(uid: string): Promise<ConsoleAccess | null> {
  registerConsoleAccessVerifier();
  try {
    const data = (await getFirestore().collection("users").doc(uid).get()).data();
    if (data?.stripeCustomerId && needsRevalidation(data?.subscription)) {
      try {
        await syncAccountFromStripe(uid);
      } catch (err: any) {
        console.error(`[account-access] revalidation failed; using the stored decision: ${err?.message ?? err}`);
      }
    }
    // `enforced`: whether Free accounts are refused yet (FREE_PLAN_ENFORCEMENT);
    // the UI disables authoring controls only when they would be.
    return { ...(await readAccess(uid)), enforced: freePlanEnforced() };
  } catch (err: any) {
    console.error(`[account-access] could not read access: ${err?.message ?? err}`);
    return null;
  }
}
