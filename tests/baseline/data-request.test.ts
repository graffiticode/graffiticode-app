// Error handling 3d (review of #153): the console's `data` query keeps a
// failed request a failure — a GraphQL error with the public fields — and a
// successful answer with null data stays data. It used to answer
// { data: { data: null } } for both, and the browser took a refusal as success.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { start, userToken, type Harness, type DataResponder } from "./harness";
import { errorOf, ok } from "./helpers";

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h?.stop(); });
beforeEach(async () => { await h.resetFirestore(); });

const alice = { token: userToken("alice") };
const query = (data: DataResponder) => { h.setData(data); return h.gql(`query($id:String!){ data(id:$id) }`, { id: "task-1" }, alice); };

test("an HTTP 401 is a GraphQL error with the api's reason, category and recovery, not data: null", async () => {
  const r = await query(() => ({ status: 401, body: { status: "error", error: { code: 401, message: "the token has expired", reason: "token-expired", category: "authentication", version: 1, recovery: { action: "reauthenticate", operation: null } } } }));
  assert.equal(r.body.data?.data ?? null, null);
  const e = errorOf(r);
  assert.equal(e.message, "the token has expired");
  assert.deepEqual(e.extensions, { code: "data_request_failed", version: 1, reason: "token-expired", category: "authentication", recovery: { action: "reauthenticate", operation: null }, status: 401 });
});

test("a refusal without public fields: its category from the status, a recovery only where one is safe", async () => {
  const forbidden = errorOf(await query(() => ({ status: 403, body: { status: "error", error: { message: "no" } } })));
  assert.deepEqual([forbidden.extensions.category, forbidden.extensions.recovery], ["permission", { action: "none", operation: null }]);
  const unauth = errorOf(await query(() => ({ status: 401, body: {} })));
  assert.deepEqual([unauth.extensions.category, unauth.extensions.recovery.action], ["authentication", "reauthenticate"]);
});

test("an outage or a cut-off answer: unavailable, retry-same-key (a read is safe to repeat)", async () => {
  for (const data of [
    (() => ({ status: 503, body: { status: "error", error: { message: "down" } } })) as DataResponder,
    (() => ({ status: 200, body: null, cutAfter: '{"status":"success","data":{"a' })) as DataResponder,
  ]) {
    const e = errorOf(await query(data));
    assert.deepEqual([e.extensions.code, e.extensions.category, e.extensions.recovery], ["data_request_failed", "unavailable", { action: "retry-same-key", operation: null }]);
  }
});

test("a successful answer with null data is data: no error", async () => {
  const r = await query(() => ({ status: 200, body: { status: "success", data: null } }));
  assert.equal(ok(r).data, "null");
});

test("a compile's own errors are data too: the envelope, with its diagnostics", async () => {
  const envelope = { data: null, errors: [{ message: "Undefined reference 'foo'.", from: 0, to: 3 }] };
  const r = await query(() => ({ status: 200, body: { status: "success", data: envelope } }));
  assert.deepEqual(JSON.parse(ok(r).data), envelope);
});
