// node:test via tsx: `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { actAsGrantAnswer, DEFAULT_CALLERS, parseGrantCallers, type GrantDeps } from "./act-as-grant";
import { UserTokenRejected, UserTokenUnavailable } from "@graffiticode-app/core/auth";

const AUD = "urn:graffiticode:console:act-as-grant";
const MCP = "mcp-run@graffiticode-app.iam.gserviceaccount.com";
const OPENAPI = "openapi-run@graffiticode-app.iam.gserviceaccount.com";
const GEN = "0b6d3c1e-8a3f-4c55-9a1e-2f7d6b4c8e10";
const signed: any[] = [];

// Identity tokens are `email|aud`; user tokens are `user:<uid>`.
const deps = (over: Partial<GrantDeps> = {}): GrantDeps => ({
  audience: AUD,
  callers: DEFAULT_CALLERS,
  verifyIdToken: async ({ idToken, audience }) => {
    const [email, aud] = idToken.split("|");
    if (aud !== audience) throw new Error("audience");
    return { iss: "https://accounts.google.com", email, email_verified: true, aud };
  },
  verifyUserToken: async token => {
    if (!token.startsWith("user:")) throw new UserTokenRejected("bad token");
    return { uid: token.slice(5) };
  },
  sign: grant => { signed.push(grant); return `grant-for-${grant.uid}`; },
  freePlanUid: "trial",
  evalUid: "eval",
  now: () => 1000,
  ...over,
});
const ask = (callerIdentity: string | undefined, authorization: string | undefined, body: unknown, d = deps()) =>
  actAsGrantAnswer({ callerIdentity, authorization, body }, d);
const generation = { flow: "generation", generationId: GEN };

test("grants to the verified user's own uid, never one the request names", async () => {
  signed.length = 0;
  const r = await ask(`${MCP}|${AUD}`, "Bearer user:bob", generation);
  assert.deepEqual(r, { status: 200, body: { grant: "grant-for-bob" } });
  assert.deepEqual(signed, [{ purpose: "generation", uid: "bob", subject: GEN, notAfter: 1000 + 60 * 60_000 }]);
  for (const extra of [{ uid: "alice" }, { u: "alice" }, { user: "alice" }]) {
    assert.equal((await ask(`${MCP}|${AUD}`, "Bearer user:bob", { ...generation, ...extra })).status, 400);
  }
  assert.equal(signed.length, 1, "nothing signed for a refused request");
});

test("only mcp-run@ and openapi-run@, by a token for this route's audience", async () => {
  assert.deepEqual(parseGrantCallers(undefined), [MCP, OPENAPI]);
  assert.deepEqual(parseGrantCallers(" a@x , b@x "), ["a@x", "b@x"]);
  assert.equal((await ask(`${OPENAPI}|${AUD}`, "Bearer user:alice", generation)).status, 200);
  for (const identity of [undefined, "", `console-run@graffiticode-app.iam.gserviceaccount.com|${AUD}`, `${MCP}|urn:graffiticode:auth`, "garbage"]) {
    assert.equal((await ask(identity, "Bearer user:alice", generation)).status, 403, String(identity));
  }
  // The caller is checked first: a refused caller learns nothing about the request or user.
  assert.equal((await ask(undefined, undefined, { flow: "nope" })).status, 403);
});

test("a missing or unverified user token is 401", async () => {
  for (const authorization of [undefined, "", "user:alice", "Basic user:alice", "Bearer someone-else"]) {
    assert.equal((await ask(`${MCP}|${AUD}`, authorization, generation)).status, 401, String(authorization));
  }
});

test("an auth outage is 503 with no grant; only a definitive refusal is 401", async () => {
  const failures: [string, () => Promise<never>][] = [
    ["unavailable", async () => { throw new UserTokenUnavailable("auth service did not answer within 10000ms"); }],
    ["unclassified", async () => { throw new Error("socket hang up"); }],
  ];
  for (const [name, verifyUserToken] of failures) {
    signed.length = 0;
    const r = await ask(`${MCP}|${AUD}`, "Bearer user:alice", generation, deps({ verifyUserToken }));
    assert.equal(r.status, 503, name);
    assert.deepEqual(r.body, { error: "Unavailable" }, name);
    assert.equal(signed.length, 0, name);
  }
  signed.length = 0;
  const refused = await ask(`${MCP}|${AUD}`, "Bearer user:alice", generation, deps({ verifyUserToken: async () => { throw new UserTokenRejected("refused"); } }));
  assert.equal(refused.status, 401);
  assert.equal(signed.length, 0);
});

test("only the existing flows: service jobs and anything else are 400", async () => {
  for (const body of [{ flow: "service-job", jobId: GEN }, { flow: "service_job", generationId: GEN }, { flow: "effect", sourceId: `save-${GEN}`, kind: "billing", taskId: "t" }, null]) {
    assert.equal((await ask(`${MCP}|${AUD}`, "Bearer user:alice", body)).status, 400, JSON.stringify(body));
  }
  signed.length = 0;
  const effect = await ask(`${MCP}|${AUD}`, "Bearer user:alice", { flow: "effect", sourceId: `save-${GEN}`, kind: "connection_write", taskId: "t1" });
  assert.equal(effect.status, 200);
  assert.deepEqual(signed, [{ purpose: "effect", uid: "alice", subject: `save-${GEN}:connection_write:t1`, notAfter: 1000 + 7 * 24 * 60 * 60_000 }]);
});

test("no grant for the free-plan account; no effect grant for the eval account", async () => {
  assert.equal((await ask(`${MCP}|${AUD}`, "Bearer user:trial", generation)).status, 403);
  assert.equal((await ask(`${MCP}|${AUD}`, "Bearer user:eval", generation)).status, 200);
  assert.equal((await ask(`${MCP}|${AUD}`, "Bearer user:eval", { flow: "effect", sourceId: `save-${GEN}`, kind: "connection_write", taskId: "t" })).status, 403);
});

test("a signing failure propagates (the route answers 503), never a grant", async () => {
  await assert.rejects(ask(`${MCP}|${AUD}`, "Bearer user:alice", generation, deps({ sign: () => { throw new Error("ACT_AS_GRANT_SECRET must be at least 32 characters"); } })));
});
