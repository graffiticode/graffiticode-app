#!/usr/bin/env node
/**
 * Marked/unmarked rollout (core/src/marks.ts, marks-admin.ts). Dry run unless --apply.
 *
 *   npx tsx scripts/backfill-unmarked.ts [--apply]              unviewed items -> mark 6 (needs the fence on)
 *   npx tsx scripts/backfill-unmarked.ts --revert [--apply]     mark 6 -> green + unviewed (rollback; fence off first)
 *   npx tsx scripts/backfill-unmarked.ts --count                items at mark 6 (rollback check: must be 0)
 *   npx tsx scripts/backfill-unmarked.ts --drop-field [--apply] delete `unviewed` where the mark agrees (Release B)
 *
 * Run the backfill twice: the second pass must report 0 changed.
 */
import { backfillUnmarked, countUnmarked, dropUnviewedField, revertUnmarked } from "@graffiticode-app/core/marks-admin";

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  if (argv.includes("--count")) {
    console.log(`items at mark 6: ${await countUnmarked()}`);
    return;
  }
  const pass = argv.includes("--revert") ? revertUnmarked : argv.includes("--drop-field") ? dropUnviewedField : backfillUnmarked;
  const result = await pass({ apply });
  console.log(`${apply ? "applied" : "dry run"}: ${JSON.stringify(result)}`);
  if (result.fenceOff > 0) console.log("Some items were skipped because the marks fence is off.");
}

main().catch(err => { console.error(err.message ?? err); process.exit(2); });
