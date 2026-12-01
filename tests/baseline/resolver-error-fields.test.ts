// Error handling follow-up app#146: the console resolvers' own early
// rejections carry the public fields (code, version, category, recovery, and
// a reason where there is one), through the real console schema, with every
// message exactly as it was.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness } from "./harness";
import { createItem, errorOf } from "./helpers";

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h?.stop(); });
beforeEach(async () => {
  await h.resetFirestore();
  h.enablePolicy();
  h.setConnections([{ connectionId: "conn-1", backend: "learnosity", status: "active", label: "Item bank", ownerPermissions: null }]);
});

const OWNER = "a".repeat(40);
const alice = { token: userToken("alice") };
const owner = { token: userToken(OWNER) };
const freePlan = { freePlan: "baseline-free-plan-key" };
const NONE = { action: "none", operation: null };

// The error a request gives, its message and its public extensions.
async function refusal(query: string, variables: Record<string, unknown>, auth: any) {
  const e = errorOf(await h.gql(query, variables, auth));
  return { message: e.message, extensions: e.extensions ?? null };
}
const fields = (code: string, category: string, recovery = NONE, reason?: string) =>
  ({ code, version: 1, ...(reason ? { reason } : {}), category, recovery });

const RETRY_WRITE = `mutation($id:String!){ retryItemWrite(id:$id){ id } }`;
const SHARE_ITEM = `mutation($i:String!,$t:String!){ shareItem(itemId:$i, targetUserId:$t){ success } }`;
const SHARE_CONNECTION = `mutation($c:String!,$e:String,$a:String,$p:[PermissionInput!]!){ shareConnection(connectionId:$c, email:$e, accountId:$a, permissions:$p) }`;
const CREATE_CONNECTION = `mutation{ createConnection(backend:"learnosity", label:"x", key:"k", secret:"s"){ connectionId } }`;
const CLAIM = `mutation($t:String!){ claimFreePlanSession(token:$t){ transferred } }`;
const CLAIM_RESPONSES = `mutation($t:String!,$a:String!){ claimSurveyResponses(token:$t, actionId:$a){ status } }`;
const TRANSFER = `mutation($i:String!,$r:String!,$a:String!){ transferSurveyResponse(itemId:$i, recipientId:$r, actionId:$a){ status } }`;

test("a free-plan caller is refused connections and sharing as core refuses them: permission, no recovery", async () => {
  assert.deepEqual(await refusal(RETRY_WRITE, { id: "item-x" }, freePlan),
    { message: "Connections require a full account.", extensions: fields("forbidden", "permission") });
  assert.deepEqual(await refusal(SHARE_ITEM, { i: "item-x", t: OWNER }, freePlan),
    { message: "Sharing requires a full account.", extensions: fields("forbidden", "permission") });
  assert.deepEqual(await refusal(TRANSFER, { i: "item-x", r: OWNER, a: "act-1" }, freePlan),
    { message: "Transfers require a full account.", extensions: fields("forbidden", "permission") });
  assert.deepEqual(await refusal(CLAIM, { t: "x" }, freePlan),
    { message: "Claim requires a real account, not a free-plan session.", extensions: fields("forbidden", "permission") });
  assert.deepEqual(await refusal(CLAIM_RESPONSES, { t: "x", a: "act-1" }, freePlan),
    { message: "Claim requires a real account, not a free-plan session.", extensions: fields("forbidden", "permission") });
});

test("a missing credential says to sign in: authentication, reauthenticate", async () => {
  const signIn = fields("unauthenticated", "authentication", { action: "reauthenticate", operation: null });
  assert.deepEqual(await refusal(CLAIM, { t: "x" }, null), { message: "Authentication required.", extensions: signIn });
  assert.deepEqual(await refusal(CLAIM_RESPONSES, { t: "x", a: "act-1" }, null), { message: "Authentication required.", extensions: signIn });
  assert.deepEqual(await refusal(TRANSFER, { i: "item-x", r: OWNER, a: "act-1" }, null), { message: "Authentication required.", extensions: signIn });
});

test("an invalid claim link is refused: permission, no recovery", async () => {
  const r = await refusal(CLAIM, { t: "not-a-claim-token" }, alice);
  assert.match(r.message, /^Invalid or expired claim link: /);
  assert.deepEqual(r.extensions, fields("forbidden", "permission"));
});

test("arguments that can't be used as given: malformed, no recovery", async () => {
  const bad = fields("invalid_input", "malformed");
  const id40 = "An account ID is 40 hexadecimal characters, with or without 0x.";
  assert.deepEqual(await refusal(SHARE_ITEM, { i: "item-x", t: "nope" }, alice), { message: id40, extensions: bad });
  assert.deepEqual(await refusal(TRANSFER, { i: "item-x", r: "nope", a: "act-1" }, alice), { message: id40, extensions: bad });
  assert.deepEqual(await refusal(SHARE_CONNECTION, { c: "conn-1", a: "nope", p: [{ lang: "0176", fn: "save" }] }, alice), { message: id40, extensions: bad });
  assert.deepEqual(await refusal(SHARE_CONNECTION, { c: "conn-1", p: [{ lang: "0176", fn: "save" }] }, alice),
    { message: "Enter an email address or an account ID.", extensions: bad });
  assert.deepEqual(await refusal(SHARE_CONNECTION, { c: "conn-1", e: "not-an-email", p: [{ lang: "0176", fn: "save" }] }, alice),
    { message: "Enter a valid email address.", extensions: bad });
  assert.deepEqual(await refusal(SHARE_CONNECTION, { c: "conn-1", e: "bob@example.com", p: [] }, alice),
    { message: "Choose at least one function.", extensions: bad });
  assert.deepEqual(await refusal(SHARE_CONNECTION, { c: "conn-1", a: OWNER, p: [{ lang: "0176", fn: "save" }] }, owner),
    { message: "You already own this connection.", extensions: bad });
});

test("what isn't there: not found", async () => {
  assert.deepEqual(await refusal(SHARE_CONNECTION, { c: "conn-1", a: "b".repeat(40), p: [{ lang: "0176", fn: "save" }] }, alice),
    { message: "No account has that ID.", extensions: fields("not_found", "malformed") });
  assert.deepEqual(await refusal(`query($id:String!){ itemData(id:$id) }`, { id: "no-such-item" }, alice),
    { message: "Item not found or has no associated task", extensions: fields("not_found", "malformed") });
});

test("an account lookup that can't answer may be retried: unavailable, retry-same-key", async () => {
  h.setAccountLookup(() => ({ status: 503, body: { status: "error" } }));
  assert.deepEqual(await refusal(SHARE_CONNECTION, { c: "conn-1", a: "b".repeat(40), p: [{ lang: "0176", fn: "save" }] }, alice), {
    message: "Could not look up that account right now. Try again.",
    extensions: fields("unavailable", "unavailable", { action: "retry-same-key", operation: null }),
  });
});

test("a Policy refusal keeps its message and carries Policy's reason, category and recovery", async () => {
  h.setPolicy(() => ({ status: 403, body: { status: "error", error: { code: 403, message: "no", reason: "not-owner", category: "permission", version: 1, recovery: { action: "change-connection", operation: null } } } }));
  assert.deepEqual(await refusal(CREATE_CONNECTION, {}, alice), {
    message: "Connection request refused: not-owner",
    extensions: fields("connection_refused", "permission", { action: "change-connection", operation: null }, "not-owner"),
  });
});

// Review of #161: without a recovery from Policy, what may be done again
// follows from what may have happened and whether the request writes.
const READ_GRANTS = `query($c:String!){ connectionGrants(connectionId:$c){ grantId } }`;
const CHECK = { action: "read-existing", operation: null };
const RETRY = { action: "retry-same-key", operation: null };

test("an unreadable successful answer to a write: the outcome is unknown, so check before repeating, never retry", async () => {
  let created = 0;
  h.setPolicy(({ method, path }) => {
    if (method === "POST" && path === "/v1/connections") { created++; return { status: 200, raw: "<html>ok</html>" }; }
    return undefined;
  });
  const r = await refusal(CREATE_CONNECTION, {}, alice);
  assert.equal(r.message, "Connection request refused: 200");
  assert.deepEqual(r.extensions, fields("connection_refused", "unavailable", CHECK));
  assert.equal(created, 1, "Policy received the write once");
});

test("a 5xx without recovery: a write may have been made (check first); a read may be retried", async () => {
  h.setPolicy(() => ({ status: 503, body: { status: "error", error: { message: "down" } } }));
  assert.deepEqual(await refusal(CREATE_CONNECTION, {}, alice), {
    message: "Connection request refused: 503",
    extensions: fields("connection_refused", "unavailable", CHECK),
  });
  h.setPolicy(() => ({ status: 500, raw: "Internal Server Error" }));
  assert.deepEqual((await refusal(CREATE_CONNECTION, {}, alice)).extensions, fields("connection_refused", "unavailable", CHECK));
  assert.deepEqual((await refusal(READ_GRANTS, { c: "conn-1" }, alice)).extensions, fields("connection_refused", "unavailable", RETRY));
  h.setPolicy(() => ({ status: 200, raw: "not json" }));
  assert.deepEqual((await refusal(READ_GRANTS, { c: "conn-1" }, alice)).extensions, fields("connection_refused", "unavailable", RETRY));
});

test("a request that was never sent may be sent again, even a write", async () => {
  h.disablePolicy();
  assert.deepEqual(await refusal(CREATE_CONNECTION, {}, alice), {
    message: "Connection request refused: unavailable",
    extensions: fields("connection_refused", "unavailable", RETRY, "unavailable"),
  });
});

test("a 4xx refusal did nothing: final, sign in again after a 401, retry after a 429; fields of the wrong shape are dropped", async () => {
  h.setPolicy(() => ({ status: 403, body: { status: "error", error: { message: "no" } } }));
  assert.deepEqual((await refusal(CREATE_CONNECTION, {}, alice)).extensions, fields("connection_refused", "permission"));
  h.setPolicy(() => ({ status: 429, body: { status: "error", error: { message: "slow down" } } }));
  assert.deepEqual((await refusal(CREATE_CONNECTION, {}, alice)).extensions, fields("connection_refused", "unavailable", RETRY));
  h.setPolicy(() => ({ status: 401, body: { status: "error", error: { reason: "Not A Reason!", category: "nonsense", recovery: { action: "explode" } } } }));
  assert.deepEqual(await refusal(CREATE_CONNECTION, {}, alice), {
    // The message is what it always was (it names whatever Policy sent); only the extensions check the fields.
    message: "Connection request refused: Not A Reason!",
    extensions: fields("connection_refused", "authentication", { action: "reauthenticate", operation: null }),
  });
});

test("Policy's own recovery, when it sends a valid one, decides even for a write", async () => {
  h.setPolicy(() => ({ status: 503, body: { status: "error", error: { reason: "policy-unavailable", category: "unavailable", version: 1, recovery: RETRY } } }));
  assert.deepEqual((await refusal(CREATE_CONNECTION, {}, alice)).extensions, fields("connection_refused", "unavailable", RETRY, "policy-unavailable"));
});

test("a refused reconciliation keeps its plain-language message and carries the refusal's fields", async () => {
  h.setCommand(() => ({ status: 200, body: { status: "success", data: { commandId: "c:1", statusUrl: "/command/c%3A1", result: "none", outcome: "uncertain",
    failure: { version: 1, reason: "compile-response-lost", category: "unavailable", message: "x", recovery: { action: "reconcile", operation: "write" }, stage: "s0", phase: "start" } } } }));
  const item = await createItem(h, alice, { lang: "0176" });
  h.setReconcile(() => ({ status: 403, body: { status: "error", error: { reason: "not-owner", category: "permission", version: 1, recovery: { action: "change-connection", operation: null } } } }));
  assert.deepEqual(await refusal(`mutation($id:String!){ reconcileItemWrite(id:$id){ id } }`, { id: item.id }, alice), {
    message: "Your access to this connection no longer covers saving, so you can't check this save.",
    extensions: fields("connection_refused", "permission", { action: "change-connection", operation: null }, "not-owner"),
  });
});
