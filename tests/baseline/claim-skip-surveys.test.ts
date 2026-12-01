// The ordinary claim (core/src/claims.ts claimFreePlanSession) with RESPONDENT_SESSIONS on: it
// copies the workspace's ordinary items, skips its survey responses (L0182) and reports them,
// leaving their sources untouched; each item is classified from its canonical task before
// anything is copied, and an uncertain one refuses the whole claim. With the flag off it copies
// everything, as before. Through the console's GraphQL handler, as the claim page calls it.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, TRIAL_UID, type Harness } from "./harness";
import { errorOf, ok } from "./helpers";

let h: Harness;
let parseCode: any;
let mintClaimToken: any;
before(async () => {
  h = await start();
  ({ parseCode } = await import("@graffiticode-app/core/lib/task-api"));
  ({ mintClaimToken } = await import("@graffiticode-app/core/lib/claim-token"));
});
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  process.env.RESPONDENT_SESSIONS = "on";
  await h.db.doc("users/alice").set({ uid: "alice" });
});
afterEach(() => { delete process.env.RESPONDENT_SESSIONS; });

const ALICE = { token: userToken("alice") };
const PROGRAM = 'survey [id "civic-priorities" session-id get-val-public "itemId" response [choices ["parks"]]]..';
const ORDINARY = { root: 1, "1": { tag: "PROG", elts: [] } };
const live = { freePlan: true, sessionNamespace: "ws-a", expiresAt: Date.now() + 3_600_000 };
const ref = (id: string) => h.db.doc(`users/${TRIAL_UID}/items/${id}`);
const aliceItems = async () => (await h.db.collection("users/alice/items").get()).docs.map((d: any) => d.data());
const trialState = async () => (await h.db.collection(`users/${TRIAL_UID}/items`).get()).docs.map((d: any) => ({ id: d.id, data: d.data(), at: d.updateTime.toMillis() }));

const survey = async (id: string, extra: Record<string, unknown> = {}) => {
  const r = await parseCode({ lang: "0182", src: PROGRAM, publicValues: { itemId: id } });
  const code = JSON.parse(r.code);
  await ref(id).set({ id, name: id, lang: "0182", mark: 1, help: "[]", client: "mcp", created: 1, updated: 1, taskId: h.addTask({ lang: "0182", code }), code, respondentSession: id, ...live, ...extra });
};
const ordinary = async (id: string, extra: Record<string, unknown> = {}) => {
  await ref(id).set({ id, name: id, lang: "0175", mark: 1, help: "[]", client: "mcp", created: 1, updated: 1, taskId: h.addTask({ lang: "0175", code: { ...ORDINARY, id } }), code: ORDINARY, ...live, ...extra });
};

const claim = async (workspace = "ws-a") => h.gql(`mutation($t:String!){
  claimFreePlanSession(token:$t){ transferred sessionNamespace items { id lang } skipped { sourceId lang reason } }
}`, { t: await mintClaimToken({ sessionNamespace: workspace, sessionUuid: "u-1" }) }, ALICE);

test("ordinary items are copied; survey responses are skipped, reported and left untouched", async () => {
  await ordinary("item-o1");
  await ordinary("item-o2");
  await survey("item-s1");
  await survey("item-s2");
  // A survey response with no program at all: its label decides.
  await ref("item-s0").set({ id: "item-s0", name: "empty", lang: "0182", mark: 1, client: "mcp", created: 1, updated: 1, taskId: null, respondentSession: "item-s0", ...live });
  // Expired, and another workspace's: not part of the claim.
  await survey("item-x", { expiresAt: Date.now() - 1 });
  await ordinary("item-w", { sessionNamespace: "ws-b" });
  const surveysBefore = (await trialState()).filter(i => i.id.startsWith("item-s"));
  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 2);
  assert.deepEqual(out.items.map((i: any) => i.lang), ["0175", "0175"]);
  assert.deepEqual(out.skipped.map((s: any) => [s.sourceId, s.lang, s.reason]).sort(), [
    ["item-s0", "0182", "survey-response"], ["item-s1", "0182", "survey-response"], ["item-s2", "0182", "survey-response"],
  ]);
  const mine = await aliceItems();
  assert.deepEqual(mine.map((i: any) => i.name).sort(), ["item-o1", "item-o2"]);
  assert.ok(mine.every((i: any) => i.lang === "0175" && i.respondentSession === undefined));
  // The survey sources are byte-identical, update times included.
  assert.deepEqual((await trialState()).filter(i => i.id.startsWith("item-s")), surveysBefore);
});

test("a workspace of only survey responses copies nothing and reports them", async () => {
  await survey("item-s1");
  const before = await trialState();
  const out = ok(await claim()).claimFreePlanSession;
  assert.deepEqual([out.transferred, out.items, out.skipped.map((s: any) => s.sourceId)], [0, [], ["item-s1"]]);
  assert.equal((await aliceItems()).length, 0);
  assert.deepEqual(await trialState(), before);
});

test("an uncertain item refuses the whole claim before anything is copied", async () => {
  const cases: Array<[string, () => Promise<void>, RegExp]> = [
    ["an unreadable task", () => ref("item-u").set({ id: "item-u", name: "u", lang: "0175", mark: 1, client: "mcp", created: 1, updated: 1, taskId: "no-such-task", ...live }), /couldn't be read/],
    ["a survey labelled otherwise", () => survey("item-u", { lang: "0175" }), /language and its program's disagree/],
    ["an ordinary task labelled a survey", () => ordinary("item-u", { lang: "0182" }), /language and its program's disagree/],
    ["a cached program with no task", () => ref("item-u").set({ id: "item-u", name: "u", lang: "0175", mark: 1, client: "mcp", created: 1, updated: 1, taskId: null, code: ORDINARY, ...live }), /couldn't be checked against its task/],
  ];
  for (const [name, make, why] of cases) {
    await h.resetFirestore();
    await h.db.doc("users/alice").set({ uid: "alice" });
    await ordinary("item-o1");
    await survey("item-s1");
    await make();
    const before = await trialState();
    assert.match(errorOf(await claim()).message, why, name);
    assert.equal((await aliceItems()).length, 0, name);
    assert.deepEqual(await trialState(), before, name);
  }
});

test("flag off: every item is copied, as before, and nothing is reported skipped", async () => {
  delete process.env.RESPONDENT_SESSIONS;
  await ordinary("item-o1");
  await survey("item-s1");
  const out = ok(await claim()).claimFreePlanSession;
  assert.equal(out.transferred, 2);
  assert.deepEqual(out.skipped, []);
  const mine = await aliceItems();
  assert.deepEqual(mine.map((i: any) => i.lang).sort(), ["0175", "0182"]);
  // As before: a copy never carries the source's session.
  assert.ok(mine.every((i: any) => i.respondentSession === undefined));
});
