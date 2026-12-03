#!/usr/bin/env node
// Vendors graffiticode's shared failure table and public-error fixtures into
// packages/core/src/failure-table (error handling step 4d), and pins them.
//
//   node scripts/vendor-failure-table.mjs <path to a graffiticode clone> [commit]
//
// The files are read with `git show <commit>:<path>` from that clone (commit
// defaults to origin/main), never from its working tree, so what is vendored is
// exactly a committed version. pin.json records the source repository, the
// full commit and each file's sha256; packages/core/test/failure-table.test.ts
// checks the vendored files against it. CI never runs this script and never
// reads a neighboring checkout: it checks only what is committed here.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [clone, ref = "origin/main"] = process.argv.slice(2);
if (!clone) {
  console.error("usage: node scripts/vendor-failure-table.mjs <graffiticode clone> [commit]");
  process.exit(2);
}
const FILES = {
  "failures.json": "languages/l0000/crates/core/src/failures.json",
  "public-errors.json": "packages/common/fixtures/public-errors.json",
};
const git = (...args) => execFileSync("git", ["-C", clone, ...args]);
const commit = git("rev-parse", `${ref}^{commit}`).toString().trim();
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "core", "src", "failure-table");
mkdirSync(out, { recursive: true });
const files = {};
for (const [name, path] of Object.entries(FILES)) {
  const bytes = git("show", `${commit}:${path}`);
  writeFileSync(join(out, name), bytes);
  files[name] = { path, sha256: createHash("sha256").update(bytes).digest("hex") };
}
const pin = { repository: "graffiticode/graffiticode", commit, files };
writeFileSync(join(out, "pin.json"), `${JSON.stringify(pin, null, 2)}\n`);
console.log(`vendored ${Object.keys(files).join(", ")} from ${commit}`);
