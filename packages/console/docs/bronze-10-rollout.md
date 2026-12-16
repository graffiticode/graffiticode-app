# Bronze $10/mo and the Free plan (Tin): rollout status

Updated 2026-12-16. Code: #200 (Bronze $10, merged `68bb422d`) and #201 (Free plan, merged
`31ca465a`). Release config: #202 (merged `a95304f6`). Each production step was approved by the
owner. Results are operator verification by Claude (agent), not independent review.

- **Bronze** (`demo`) costs **$10/mo** for 25 items, then $0.40/item, with a $10 default spend cap.
  The reference doc is `docs/item-based-pricing.md`.
- An account **without a paid subscription is on Tin** (internal tier `free`, refusal code
  `plan_free`). Tin can view, preview, use forms, export, rename, mark and publish. It can't create,
  copy, share, recompile, generate, or edit content. Enforcement is behind `FREE_PLAN_ENFORCEMENT`
  and is **off** in production.

## How access is decided

- Only the console computes access, with `syncAccountFromStripe`, which is the code the webhook,
  reconcile, verify-access and backfill all use. It stores the decision on the user doc as
  `subscription.access = { tier, reason, until, verifiedAt, subscriptionId }`.
- Every other service reads that stored decision with `readAccess` (`core/lib/account-access.ts`).
  - System uids and `billing.comped` are paid.
  - A stored paid decision more than 1 h past `until` reads as Free (`stale`).
  - A user with no Stripe customer is Free.
  - A Stripe-linked user with no stored decision is checked by the console's
    `/api/internal/verify-access`. Services reach it through `CONSOLE_INTERNAL_URL` and
    `INTERNAL_API_KEY`. If the check fails, the request gets a 503 `access_unverified`, never paid.
- In MCP and OpenAPI, `readAccess` is only called by the authoring gate (`assertCanAuthor`), and
  only with enforcement on, so their console fallback isn't used while enforcement is off. The
  console reads access whatever the setting: billing and usage (`account-access-console.ts`) and
  `/api/internal/verify-access` call `readAccess`. With enforcement off nothing is refused, but
  access is still written and shown.

## Done

| Step | Date | Result |
|---|---|---|
| 1. Stripe test mode | 12-15 | Test `gc_bronze_monthly`. Scripted renewals $10.00 (25 items) and $12.00 (30). Test-clock signup: Stripe's period stored, usage 0/25, renewal $10.40 (item 26 at $0.40) |
| 2. Live price | 12-15 | `gc_bronze_monthly` = `price_1Un5RwLHeNFnN9Xj0cLvoJfw` ($10). Dry run reused the meter `mtr_61V5…` and the `gc_demo_meter` price `price_1U5WMULHeNFnN9XjLk63ddBN`, with no STALE |
| 3. Legacy subscribers (read-only) | 12-15 | No legacy $0 subscriptions. 4 open subscriptions, all active Silver |
| a. app allow-list | 12-16 | `rmxpo2nh6-acbc21`. Pages 200, unauthenticated `PUT /api/user` gets 403. The field allow-list (no `billing.comped`) is covered by tests |
| b. capture bridge | 12-16 | Still retired: api `BRIDGE_L0013=off`, the legacy L0013 command hold is still applied |
| c. console (= Bronze step 4) | 12-16 | `rmxpq1a2l-fba568` with `STRIPE_BRONZE_MONTHLY_PRICE_ID`. `/pricing` shows Bronze $10. Corpus ping 14/14 |
| d. MCP | 12-16 | `rmxpqmpwl-e6fa5c`, enforcement off |
| e. OpenAPI | 12-16 | `rmxpqz12y-750f8b`, enforcement off, `CONSOLE_INTERNAL_URL` and `INTERNAL_API_KEY:2`. `openapi-run` has `secretAccessor` on that one secret only |
| f. backfill + coverage | 12-16 | Dry run, then apply: 4 accounts, all `paid/subscription`. Coverage: 0 Stripe-linked accounts without access, 4/4 live paid subscriptions stored paid |

Rollback targets, from each release receipt (`.gc-deploy/releases/<release>.json`, kept with the
operator): app `app-rmxmgyp55-5015c0`, console `console-rmxnlwkug-f1f831`, MCP
`mcp-service-rmxl48qd2-bc5e00`, OpenAPI `openapi-service-rmxnnqwql-a767d2`. Run
`npm run rollback -- <service> --env production --release <release id>`.

### Backfill

Run from `packages/console`. Put the **live** key and the live console's `STRIPE_*_PRICE_ID` values
in the environment, along with `GOOGLE_CLOUD_PROJECT=graffiticode-app`, and make sure there is no
`.env.local` (it would supply test values):

```bash
node --experimental-strip-types --no-warnings scripts/backfill-access.ts             # dry run
node --experimental-strip-types --no-warnings scripts/backfill-access.ts --apply
node --experimental-strip-types --no-warnings scripts/backfill-access.ts --coverage  # exit 0 = covered
```

The script prints counts and hashed uids only. `npx tsx` also works where the sandbox allows its IPC
pipe.

### Test-mode linkage in production (fixed 12-16)

The first backfill dry run failed on one account. A step-1 test-mode signup had used a local console
pointed at production Firestore, so production held a test-mode Stripe customer. With owner
approval:
- the record was backed up;
- one guarded transaction removed only that linkage and the cached test subscription, and stored
  Tin / `no_subscription`;
- the account's items were untouched.

**Rule: Stripe test-mode runs use the Firebase emulators, never production Firestore.**

## Left to do

Each step needs owner approval. Don't continue past a failure.

1. **MCP `CONSOLE_INTERNAL_URL`** (configuration release, enforcement still off). MCP has
   `INTERNAL_API_KEY` but no URL, so a Stripe-linked account with no stored access would get 503
   `access_unverified` once enforcement is on. The config PR includes the verification plan.
2. **Enable enforcement** (`FREE_PLAN_ENFORCEMENT=on`): console, then MCP, then OpenAPI, each a
   configuration release with its own checks.
   - Before it: rerun `--coverage`, comp any internal accounts the owner names, and update the MCP
     wall copy.
   - Canaries stay paused until the owner says otherwise.
3. **Public site:** update `www` `PRICING` to $10 Bronze and Tin. **Hold** any "editing requires a
   paid plan" wording until enforcement is on and verified.

## Open items

- Real-provider (Learnosity) publishing is **unverified**. Only the baseline tests cover it
  (`tests/baseline/tin-publishing.test.ts`).
- Residual: direct gateway calls made with a user's token aren't plan-aware. Closing that needs an
  entitlement claim in the auth token.
- Funnel: a $10 Bronze signup from an unsubscribed account emits `payg_enabled` (demo → demo), not a
  plan change. Decide whether paid Bronze deserves its own event.
- Copy: the spend-cap line says "50 of budget remaining" where 25 is meant.
- The rename follow-up issue is tracked separately.
