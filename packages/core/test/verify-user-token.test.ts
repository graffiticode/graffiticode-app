// node:test via tsx: `npm test`. How a user-token verification failure is
// classified (core/src/auth.ts): only the auth service's own 400/401 refusal
// is UserTokenRejected; everything else is UserTokenUnavailable.
import test from "node:test";
import assert from "node:assert/strict";
import { verifyUserToken, UserTokenRejected, UserTokenUnavailable } from "../src/auth.js";

// The auth client turns a 400/401 answer into an Error carrying that numeric
// code; bent throws a StatusError (statusCode, no numeric code) for any other
// status; Node's network errors carry a string code.
const answered = (code: number) => async () => { throw Object.assign(new Error("Unauthenticated"), { code }); };

test("the auth service's 401 or 400 refusal is definitive", async () => {
  for (const code of [401, 400]) {
    await assert.rejects(verifyUserToken("t", { verify: answered(code) }), UserTokenRejected, String(code));
  }
});

test("an outage, an upstream failure or an odd answer is unavailable, never a refusal", async () => {
  const cases: [string, () => Promise<{ uid?: unknown }>][] = [
    ["5xx", async () => { throw Object.assign(new Error("Incorrect statusCode: 500"), { statusCode: 500 }); }],
    ["503", async () => { throw Object.assign(new Error("Incorrect statusCode: 503"), { statusCode: 503 }); }],
    ["network", async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); }],
    ["string 401", async () => { throw Object.assign(new Error("odd"), { code: "401" }); }],
    ["unreadable", async () => { throw new SyntaxError("Unexpected token < in JSON"); }],
    ["no uid", async () => ({})],
    ["empty uid", async () => ({ uid: "" })],
  ];
  for (const [name, verify] of cases) {
    await assert.rejects(verifyUserToken("t", { verify }), UserTokenUnavailable, name);
  }
});

test("no answer within the timeout is unavailable", async () => {
  const started = Date.now();
  await assert.rejects(verifyUserToken("t", { timeoutMs: 50, verify: () => new Promise(() => {}) }), UserTokenUnavailable);
  assert.ok(Date.now() - started < 2000);
});

test("a verified token yields its uid", async () => {
  assert.deepEqual(await verifyUserToken("t", { verify: async () => ({ uid: "alice", token: { sub: "alice", uid: "alice" } }) }), { uid: "alice" });
});

// The auth service's act-as token verifies (graffiticode auth routes/internal.js
// mints it with additionalClaims { act }), but it is a service acting for the
// user, never the user's own sign-in.
test("a delegated token (claims carrying act) is refused, whatever act holds", async () => {
  const act = { sub: "console-run@graffiticode-app.iam.gserviceaccount.com", purpose: "generation", subject: "g-1", installation: "graffiticode" };
  for (const value of [act, { ...act, purpose: "effect" }, { ...act, purpose: "service-job" }, {}, null, false, "x"]) {
    await assert.rejects(
      verifyUserToken("t", { verify: async () => ({ uid: "alice", token: { sub: "alice", uid: "alice", act: value } }) }),
      UserTokenRejected, JSON.stringify(value));
  }
});

test("an answer without the verified claims is unavailable: delegation can't be ruled out", async () => {
  for (const token of [undefined, null, "a-raw-token-string", ["act"]]) {
    await assert.rejects(verifyUserToken("t", { verify: async () => ({ uid: "alice", token }) }), UserTokenUnavailable, String(token));
  }
});
