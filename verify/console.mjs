// Candidate check for the console (deploy.json services.console.verify), run by
// gc-deploy against the new revision before it gets traffic.
//
// Generation protocol v2 (app tier Phase 3.5): once the Firestore floor is set,
// only an image that knows it may serve. Such an image reports its effective
// protocol at /api/health?deep=1, and it must be at least the floor. An image
// older than R1 has no such route and fails here — the same guarantee
// deploy.json's baseline gives, checked from the running candidate.

export default async ({ candidateUrl, headers, fetch, log }) => {
  const res = await fetch(`${candidateUrl}/api/health?deep=1`, { headers, redirect: "manual" });
  if (res.status !== 200) throw new Error(`/api/health?deep=1: expected 200, got ${res.status}`);
  const body = await res.json();
  const { effectiveProtocol, minProtocol } = body ?? {};
  if (!Number.isInteger(effectiveProtocol) || !Number.isInteger(minProtocol)) {
    throw new Error(`/api/health?deep=1: no protocol report (${JSON.stringify(body)})`);
  }
  if (effectiveProtocol < minProtocol) {
    throw new Error(`candidate's generation protocol ${effectiveProtocol} is below the floor ${minProtocol}`);
  }
  log(`  generation protocol: effective ${effectiveProtocol}, floor ${minProtocol}`);

  // Free plan: paid access needs the subscription's price to match a
  // configured paid price, so a revision missing one would make that plan's
  // subscribers Free. Refuse it.
  const missing = body?.missingPaidPriceEnvs;
  if (!Array.isArray(missing)) throw new Error(`/api/health?deep=1: no missingPaidPriceEnvs report`);
  if (missing.length) throw new Error(`candidate is missing paid price env(s): ${missing.join(", ")}`);
  log(`  paid price envs: all set; free-plan enforcement ${body.freePlanEnforcement}`);

  await checkBronzePrice({ candidateUrl, headers, fetch, log });
};

// The public pricing page must advertise Bronze at its current price before
// the revision takes traffic. Signed out: no auth beyond the deploy's own
// candidate-access headers. The row is located by the hooks pricing-page.ts
// emits (data-plan="demo", data-field="monthly").
const BRONZE_MONTHLY = "$10";

async function checkBronzePrice({ candidateUrl, headers, fetch, log }) {
  const res = await fetch(`${candidateUrl}/pricing`, { headers, redirect: "manual" });
  if (res.status !== 200) throw new Error(`/pricing: expected 200, got ${res.status}`);
  const html = await res.text();
  const row = html.match(/<tr[^>]*data-plan="demo"[^>]*>([\s\S]*?)<\/tr>/);
  if (!row) throw new Error("/pricing: no Bronze row (data-plan=\"demo\") found");
  const monthly = row[1].match(/<td data-field="monthly">([^<]*)<\/td>/);
  const found = monthly ? monthly[1].trim() : null;
  if (found !== BRONZE_MONTHLY) {
    const text = row[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`/pricing: Bronze monthly fee is ${found ?? "missing"}, expected ${BRONZE_MONTHLY} (row: ${text})`);
  }
  log(`  /pricing: Bronze ${found}/month`);
}
