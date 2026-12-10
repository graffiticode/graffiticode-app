#!/usr/bin/env node
/**
 * The marks writer fence (core/src/marks.ts): `off` stops every writer of mark 6
 * (unmarked) at its next transaction, for a rollback to a console that doesn't know
 * mark 6. See core/src/marks-admin.ts and scripts/backfill-unmarked.ts.
 *
 *   npx tsx scripts/marks-fence.ts status
 *   npx tsx scripts/marks-fence.ts off|on --yes
 */
import { execFileSync } from "child_process";
import { marksFenceStatus, setMarksFence } from "@graffiticode-app/core/marks-admin";

async function main() {
  const [cmd] = process.argv.slice(2);
  if (cmd === "status" || !cmd) {
    console.log(`unmarked writes: ${(await marksFenceStatus()) ? "on" : "off"}`);
    return;
  }
  if (cmd !== "on" && cmd !== "off") throw new Error("usage: marks-fence.ts status | on --yes | off --yes");
  if (!process.argv.includes("--yes")) {
    console.log(`Re-run with --yes to turn unmarked writes ${cmd}.`);
    return;
  }
  const by = execFileSync("gcloud", ["config", "get", "account"], { encoding: "utf8" }).trim() || "unknown";
  await setMarksFence({ on: cmd === "on", by });
  console.log(`unmarked writes: ${(await marksFenceStatus()) ? "on" : "off"}`);
}

main().catch(err => { console.error(err.message ?? err); process.exit(2); });
