# Bronze $10/mo — rollout status

Branch `bronze-monthly-price` (worktree `/private/tmp/gc-bronze-monthly-price`). Written 2026-12-15.

Bronze (`demo`) costs **$10/mo** for 25 items, then $0.40/item, with a $10 default spend cap. The
reference doc is `docs/item-based-pricing.md`.

## Done (code — Phase 1)

- `58c395db` sets the $10 price in `plans-config.ts`, adds the `gc_bronze_monthly` lookup key and
  `STRIPE_BRONZE_MONTHLY_PRICE_ID`, keeps mapping the legacy $0 price to `demo`, and updates the
  checkout UI and copy.
- **Webhook period fix** (`src/lib/subscription-period.ts`, used by `pages/api/webhooks/stripe.ts`):
  - It reads the period from the base item.
  - It backdates the first period to the 1st of the month **only** when a new subscription's base
    price is the configured `STRIPE_FREE_MONTHLY_PRICE_ID`. A paid Bronze subscription stores
    Stripe's own period.
  - The Checkout spend cap (else $10) applies to every new Bronze subscription, separately from the
    period.
- **Candidate check** (`verify/console.mjs`): the deploy fetches `/pricing` signed out and refuses to
  promote unless the Bronze row shows `$10`.
- **`scripts/verify-item-invoice.ts`** uses the renewal (`subscription_cycle`) invoice, compares its
  actual total with the expected one, and exits 1 on a mismatch.
- Tests: `subscription-period.test.ts` and `verify-console-pricing.test.ts`.
- Docs: `item-based-pricing.md`, `CLAUDE.md`, the `item-pricing` skill.
- Gate: lint and typecheck clean; console tests 428/428; core tests 0 failures.

**Not committed yet** — review and commit the working tree first.

## Left to do (Phase 1 rollout)

Each step is a release gate. Don't continue past a failure.

1. **Stripe test mode.** Blocked so far: no test key was available (there is no
   `packages/console/.env.local`). With a test-mode `STRIPE_SECRET_KEY` (`sk_test_…`) and the
   Bronze overage price ID `STRIPE_FREE_METER_PRICE_ID` set, run from `packages/console`:
   ```bash
   npx tsx scripts/setup-item-pricing.ts --only demo        # creates gc_bronze_monthly; note the price id
   export STRIPE_BRONZE_MONTHLY_PRICE_ID=price_…            # from the output above
   npx tsx scripts/verify-item-invoice.ts --plan demo --items 25   # renewal total must be $10.00
   npx tsx scripts/verify-item-invoice.ts --plan demo --items 30   # renewal total must be $12.00
   ```
   Record both **actual** renewal totals in the PR. Then do a manual mid-month signup on a test
   clock set to the 20th, and check that:
   - the usage page counts 0/25 from the signup date
   - the period end matches Stripe's
   - item 26 is metered at $0.40 on the next invoice
2. **Live dry run, Bronze only:**
   `STRIPE_SECRET_KEY=<live> npx tsx scripts/setup-item-pricing.ts --only demo --dry-run`.
   - It must create only `gc_bronze_monthly`.
   - It must say **"reusing"** for `gc_demo_meter`. If it reports the meter as STALE, stop: it would
     replace the price and move the lookup key.
   - Then run it for real (still `--only demo`) and record the live price id.
3. **Legacy subscriber check (live, read-only).** List subscriptions in every open status: `active`,
   `trialing`, `past_due`, `unpaid`, `incomplete`, `paused`. Look for any whose base item is
   `STRIPE_FREE_MONTHLY_PRICE_ID`. The last check found none. If any turn up, write a
   notice-then-swap script as a separate change. They keep $0 until they've been notified.
4. **Ship the price ID with the code.**
   - Add `"STRIPE_BRONZE_MONTHLY_PRICE_ID": "price_…"` (live) to the `console` `env` block in the
     root `deploy.json`, then commit and merge to `main`.
   - Keep `STRIPE_FREE_MONTHLY_PRICE_ID` set on the service.
   - From the repo root, on a clean `main`:
     ```bash
     npm run deploy -- deploy console --plan   # preview; confirm the new env var appears
     npm run deploy -- deploy console          # candidate → verify (incl. /pricing $10) → promote
     ```
   - Keep the printed release id for rollback.
   - Then run the corpus ping (see `CLAUDE.md`), since an env change counts as a code change.
5. **Public site:** update `www` `PRICING` to $10 Bronze, describing what the subscription includes.
   **Hold** any "saving requires a paid plan" wording until Phase 2's claim gate is verified.

Open question: a $10 Bronze signup from an unsubscribed account still emits the funnel event
`payg_enabled` (demo → demo), not a plan change. Decide whether paid Bronze deserves its own event.

## Phase 2 (follow-up) — subscription required to create or save

- **Creation gate** in `checkItemCreateAllowed` (`core/src/lib/usage-service.ts`): `demo` with no
  active subscription is blocked, with `plan_item_limit` and subscribe copy. Exempt
  `FREE_PLAN_UID`, `EVAL_UID`, and accounts with `subscription.comped` (new
  `scripts/comp-account.ts`, for the release-test account).
- **Claim gate:** `claimFreePlanSession` (`core/src/claims.ts`) writes copies directly, so it
  bypasses the creation gate. Gate it there. Test three cases:
  - an unsubscribed claim is refused
  - a first claim counts once
  - a retry adds no item and no charge
- **Rollout:** comp the internal accounts first, then deploy `console`, `mcp` and `openapi` from the
  same core build. Update the MCP server's wall and claim copy, then run the MCP release checks and
  an anonymous trial create.
