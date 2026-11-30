// node:test via tsx: `npm test`. The respondent-authority answer and its caller check, over
// fixtures (respondent-authority.ts, service-identity.ts). The route itself, against the
// emulator: tests/baseline/respondent-sessions.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseRespondentAuthorityConfig,
  respondentAuthorityAnswer,
  validSession,
  type RespondentRecord,
} from "./respondent-authority";
import { DEFAULT_AUDIENCE as ITEM_AUDIENCE } from "./item-authority";
import { ServiceCallerRefused, ServiceIdentityUnavailable, verifyServiceIdentity } from "./service-identity";

const AUDIENCE = "urn:graffiticode-app:respondent-authority";
const API = "api-run@graffiticode.iam.gserviceaccount.com";
const TRIAL = "trial-uid";

const record = (over: Partial<RespondentRecord> = {}): RespondentRecord =>
  ({ ownerUid: "uid-1", freePlan: false, sessionNamespace: undefined, respondentSession: undefined, consistent: true, ...over });
const answerFor = (records: RespondentRecord[], session = "item-1") =>
  respondentAuthorityAnswer({ session, findItems: async () => records, freePlanUid: TRIAL });

test("off unless the audience, the callers and the trial uid are all set, and never the item-authority audience", () => {
  assert.equal(parseRespondentAuthorityConfig({}), null);
  assert.match((parseRespondentAuthorityConfig({ RESPONDENT_AUTHORITY_AUDIENCE: AUDIENCE }) as any).error, /both required/);
  assert.match((parseRespondentAuthorityConfig({ RESPONDENT_AUTHORITY_CALLERS: API }) as any).error, /both required/);
  assert.match((parseRespondentAuthorityConfig({ RESPONDENT_AUTHORITY_AUDIENCE: ITEM_AUDIENCE, RESPONDENT_AUTHORITY_CALLERS: API }) as any).error, /differ/);
  assert.match((parseRespondentAuthorityConfig({ RESPONDENT_AUTHORITY_AUDIENCE: "x", ITEM_AUTHORITY_AUDIENCE: "x", RESPONDENT_AUTHORITY_CALLERS: API }) as any).error, /differ/);
  // Without the trial uid, a legacy shared-account item would read as a user: refused.
  assert.match((parseRespondentAuthorityConfig({ RESPONDENT_AUTHORITY_AUDIENCE: AUDIENCE, RESPONDENT_AUTHORITY_CALLERS: API }) as any).error, /FREE_PLAN_UID/);
  assert.deepEqual(parseRespondentAuthorityConfig({ RESPONDENT_AUTHORITY_AUDIENCE: AUDIENCE, RESPONDENT_AUTHORITY_CALLERS: ` ${API} , b@x.iam.gserviceaccount.com `, FREE_PLAN_UID: TRIAL }),
    { audience: AUDIENCE, callers: [API, "b@x.iam.gserviceaccount.com"], freePlanUid: TRIAL });
});

test("the exact api contract: one user holder", async () => {
  const answer = await answerFor([record()]);
  assert.deepEqual(answer, { bound: false, principal: { kind: "user", uid: "uid-1", installation: "graffiticode" } });
  assert.deepEqual(Object.keys(answer), ["bound", "principal"]);
});

test("a free-plan holder is its workspace's principal; workspaces stay apart", async () => {
  assert.deepEqual(await answerFor([record({ ownerUid: TRIAL, freePlan: true, sessionNamespace: "ws-a" })]),
    { bound: false, principal: { kind: "freePlan", uid: TRIAL, workspace: "ws-a", installation: "graffiticode" } });
  assert.deepEqual(await answerFor([record({ ownerUid: TRIAL, freePlan: true, sessionNamespace: "ws-b" })]),
    { bound: false, principal: { kind: "freePlan", uid: TRIAL, workspace: "ws-b", installation: "graffiticode" } });
});

test("never a user principal for the trial uid, and never a free-plan one without a workspace", async () => {
  // A legacy shared-account item without the free-plan mark.
  assert.deepEqual(await answerFor([record({ ownerUid: TRIAL })]), { unknown: true });
  assert.deepEqual(await answerFor([record({ ownerUid: TRIAL, sessionNamespace: "ws-a" })]), { unknown: true });
  assert.deepEqual(await answerFor([record({ ownerUid: TRIAL, freePlan: true })]), { unknown: true });
  assert.deepEqual(await answerFor([record({ ownerUid: TRIAL, freePlan: true, sessionNamespace: "" })]), { unknown: true });
  assert.deepEqual(await answerFor([record({ ownerUid: TRIAL, freePlan: true, sessionNamespace: 7 })]), { unknown: true });
  // A free-plan mark under another account is inconsistent: unknown.
  assert.deepEqual(await answerFor([record({ ownerUid: "uid-1", freePlan: true, sessionNamespace: "ws-a" })]), { unknown: true });
});

test("missing, ownerless and duplicate holders", async () => {
  assert.deepEqual(await answerFor([]), { unknown: true });
  assert.deepEqual(await answerFor([record({ ownerUid: null })]), { unknown: true });
  assert.deepEqual(await answerFor([record(), record({ ownerUid: "uid-2" })]), { ambiguous: true });
  assert.deepEqual(await answerFor([record(), record()]), { ambiguous: true });
  assert.deepEqual(await answerFor([record({ consistent: false })]), { ambiguous: true });
});

test("an item that continues another session doesn't hold its own id", async () => {
  assert.deepEqual(await answerFor([record({ respondentSession: "item-1" })]), { bound: false, principal: { kind: "user", uid: "uid-1", installation: "graffiticode" } });
  assert.deepEqual(await answerFor([record({ respondentSession: "item-0" })]), { unknown: true });
});

test("any non-empty session, as L0182 accepts one; a lookup failure is never unknown", async () => {
  assert.equal(validSession(""), false);
  assert.equal(validSession(7), false);
  for (const session of ["a/b", "has space", "__proto__", "x".repeat(600), "ünïcode"]) {
    assert.equal(validSession(session), true);
    let asked: string | null = null;
    await respondentAuthorityAnswer({ session, findItems: async s => { asked = s; return []; }, freePlanUid: TRIAL });
    assert.equal(asked, session);
  }
  // Longer than any item id can be: unknown, without a lookup.
  let looked = false;
  assert.deepEqual(await respondentAuthorityAnswer({ session: "x".repeat(1501), findItems: async () => { looked = true; return []; }, freePlanUid: TRIAL }), { unknown: true });
  assert.equal(looked, false);
  await assert.rejects(respondentAuthorityAnswer({ session: "s", findItems: async () => { throw new Error("unavailable"); }, freePlanUid: TRIAL }), /unavailable/);
  // No trial uid: no answer at all.
  await assert.rejects(respondentAuthorityAnswer({ session: "s", findItems: async () => [record()], freePlanUid: "" }), /trial uid/);
});

const token = (over: Record<string, unknown> = {}) => ({ iss: "https://accounts.google.com", email: API, email_verified: true, aud: AUDIENCE, ...over });
const verify = (header: string | undefined, payload: Record<string, unknown> | Error, callers = [API]) => verifyServiceIdentity({
  header,
  audience: AUDIENCE,
  callers,
  verifyIdToken: payload instanceof Error ? async () => { throw payload; } : async () => payload as any,
});

test("X-Caller-Identity: the listed caller, for this route's audience, only", async () => {
  assert.equal(await verify("t", token()), API);
  for (const [header, payload] of [
    [undefined, token()],
    ["", token()],
    ["t", new Error("Wrong recipient")],
    ["t", token({ email: "someone@example.com" })],
    ["t", token({ email_verified: false })],
    ["t", token({ iss: "https://evil.example" })],
    ["t", token({ aud: ITEM_AUDIENCE })],
  ] as const) {
    await assert.rejects(verify(header as any, payload as any), ServiceCallerRefused);
  }
  // A right audience from an unlisted caller.
  await assert.rejects(verify("t", token(), ["other@x.iam.gserviceaccount.com"]), ServiceCallerRefused);
  // Google's certificates unreachable: temporary, not a refusal.
  await assert.rejects(verify("t", Object.assign(new Error("request failed"), { cause: { code: "ECONNRESET" } })), ServiceIdentityUnavailable);
  await assert.rejects(verify("t", Object.assign(new Error("certs"), { response: { status: 503 } })), ServiceIdentityUnavailable);
});

test("passes the route's own audience to verification", async () => {
  let asked: any;
  await verifyServiceIdentity({ header: "t", audience: AUDIENCE, callers: [API], verifyIdToken: async args => { asked = args; return token(); } });
  assert.deepEqual(asked, { idToken: "t", audience: AUDIENCE });
});
