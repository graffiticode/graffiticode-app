// The caller's token reaches the api's GET /data in the Authorization header,
// never in the URL, where request logs would keep it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { configFromEnv, setCoreConfig } from "../src/config.js";
import { getData, getDataForVerification } from "../src/lib/task-api.js";

const TOKEN = "user-token-value";

const withApi = async (run: (seen: Array<{ url: string; headers: Record<string, any> }>) => Promise<void>) => {
  const seen: Array<{ url: string; headers: Record<string, any> }> = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "success", data: { answer: 42 } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as any;
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: `http://127.0.0.1:${port}` }));
  try {
    await run(seen);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
};

const assertHeaderOnly = (r: { url: string; headers: Record<string, any> }, query: Record<string, string>) => {
  const url = new URL(r.url, "http://x");
  assert.equal(url.pathname, "/data");
  assert.deepEqual(Object.fromEntries(url.searchParams), query, "the URL carries the request, never a credential");
  assert.ok(!r.url.includes(TOKEN), "the token is nowhere in the URL");
  assert.equal(r.headers.authorization, TOKEN);
};

test("getData sends the token in Authorization, not the URL", async () => {
  await withApi(async seen => {
    assert.deepEqual(await getData({ authToken: TOKEN, id: "t1" }), { answer: 42 });
    await getData({ authToken: TOKEN, id: "t1", connectionId: "c1" });
    assertHeaderOnly(seen[0], { id: "t1" });
    assertHeaderOnly(seen[1], { id: "t1", connection: "c1" });
  });
});

test("getData encodes the id: a chain's '+' survives, and nothing can be appended to the query", async () => {
  await withApi(async seen => {
    await getData({ authToken: TOKEN, id: "t1+t2&access_token=x" });
    assertHeaderOnly(seen[0], { id: "t1+t2&access_token=x" });
  });
});

test("getDataForVerification sends the token in Authorization, not the URL", async () => {
  await withApi(async seen => {
    const { status, body } = await getDataForVerification({ authToken: TOKEN, id: "t1", connectionId: "c1" });
    assert.equal(status, 200);
    assert.deepEqual(body.data, { answer: 42 });
    await getDataForVerification({ authToken: TOKEN, id: "t1" });
    assertHeaderOnly(seen[0], { id: "t1", connection: "c1" });
    assertHeaderOnly(seen[1], { id: "t1" });
  });
});
