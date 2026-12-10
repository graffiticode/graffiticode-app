# Marked and unmarked items

An item is **marked** (green 1, amber 2, red 3, blue 4, hidden 5) or **unmarked** (6). Unmarked is a mark like the others: the console offers it, as an empty, light-bordered square, in every mark dropdown (the items filter and each item's own). Code: `packages/core/src/marks.ts`, `marks-admin.ts`; console `src/lib/marks.ts`.

- **What unmarks an item.** These writes, from outside the console, unmark the item:
  - an external create, revision or restore (MCP, OpenAPI)
  - a share, survey-share or claim copy that can render
  - the user choosing unmarked in the item's mark dropdown, from any mark.

  Hidden items stay hidden under external writes.
- **Only the user's own mark change marks an item again.** Viewing never changes a mark. `markItemViewed` and `acknowledgeItemViewed` are kept for consoles that still call them; they answer with the item's state and write nothing. Each transition to 6 increments `unmarkSeq`.
- **Autosaves carry content only.** The server strips `name`, `mark`, `isPublic` and `client` from any request with `clientSaveId`, or with both `help` and `mark`.

## Rollout

1. **Release A** serves new and legacy clients side by side.
   - **The marker:** new clients send `X-GC-Marks: 1`. A request without it is treated as legacy.
   - **What legacy clients see:** mark 6 appears to them as mark 1 with `unviewed: true`.
   - **Dual write:** the `unviewed` flag is written alongside the mark.
   - **Telemetry:** each legacy request logs `{event: "legacy_marks_client", op}`.
2. **Backfill:**
   1. Dry run: `tsx scripts/backfill-unmarked.ts` (in `packages/console`).
   2. Apply: `--apply`.
   3. Reconcile: run `--apply` again. It must report 0 changes.
3. **Release B:** ship it after 7 days with no `legacy_marks_client` lines.
   - It drops the bridge and the dual write.
   - Then run `--drop-field`.

## Rollback (Release A → the previous console)

1. `tsx scripts/marks-fence.ts off --yes`. Every writer reads `system/marks-protocol` in its transaction, so this stops all writes of mark 6.
2. `tsx scripts/backfill-unmarked.ts --revert`
3. `tsx scripts/backfill-unmarked.ts --count`. It must return 0; if it doesn't, repeat step 2.
4. `npm run rollback -- console --env production --release <id>`. Leave the fence off until Release A is back.

## Legacy UI limitation

Console tabs loaded from release `console-rmxi1al8h` hide an item's dot as soon as they report viewing it. The server no longer marks on view, so the item stays unmarked, but the row's dot in that tab stays hidden until the tab reloads. Its nav and language dots stay lit. Pinned by `tests/baseline/legacy-view-ack.test.ts`. Tabs from `console-rmxi3qk1a` are unaffected: the server answers mark 6.
