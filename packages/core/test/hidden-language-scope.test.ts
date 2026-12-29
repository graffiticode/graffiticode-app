// An explicit request for a hidden language is judged on that language's own entry
// (and so its scope), not on the bare text "L<id>": listLanguages() leaves hidden
// languages out, and the scope gate used to find nothing there to judge against.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { languageToJudge, listLanguages } from "../src/lib/languages.js";
import { isDiscoverable } from "../src/discovery.js";
import { loadInstallation, resetInstallation } from "../src/profile/runtime.js";

afterEach(() => resetInstallation());

test("a hidden language is not listed or discoverable, but is judged on its own entry", async () => {
  const listed = await listLanguages({});
  assert.ok(!listed.some((l) => l.id === "0189"));
  assert.equal(isDiscoverable("0189"), false);
  const judged = languageToJudge("0189", listed);
  assert.equal(judged?.id, "0189");
  assert.match(judged!.routingHint!, /codebase/);
});

test("a listed language is judged on its listed entry", async () => {
  const listed = await listLanguages({});
  assert.equal(languageToJudge("0187", listed), listed.find((l) => l.id === "0187"));
});

test("deprecated (listed nowhere) and unknown languages are not brought back", async () => {
  const listed = await listLanguages({});
  for (const id of ["0172", "0186", "9999"]) assert.equal(languageToJudge(id, listed), undefined, id);
});

test("with a profile, only a hidden language it offers is judged on its entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hidden-judge-"));
  cpSync(new URL("./fixtures/installation-example", import.meta.url).pathname, dir, { recursive: true });
  const p = JSON.parse(readFileSync(join(dir, "profile.json"), "utf8"));
  p.catalog = { languages: ["0187", "0189"], hidden: ["0189"] };
  writeFileSync(join(dir, "profile.json"), JSON.stringify(p));
  loadInstallation({ PROFILE_DIR: dir });
  const listed = await listLanguages({});
  assert.deepEqual(listed.map((l) => l.id), ["0187"]);
  assert.equal(languageToJudge("0189", listed)?.id, "0189");
  p.catalog = { languages: ["0187"] };
  writeFileSync(join(dir, "profile.json"), JSON.stringify(p));
  resetInstallation();
  loadInstallation({ PROFILE_DIR: dir });
  assert.equal(languageToJudge("0189", await listLanguages({})), undefined, "not offered");
});
