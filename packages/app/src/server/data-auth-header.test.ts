// The app server's GET /data call: the caller's token in the Authorization
// header, never in the URL, and no header at all without one.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { configFromEnv, setCoreConfig } from "@graffiticode-app/core/config";
import { getData } from "./api";

const TOKEN = "user-token-value";

test("getData sends the token in Authorization, not the URL", async () => {
  const seen: Array<{ url: string; headers: Record<string, any> }> = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "success", data: { answer: 42 } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as any;
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: `http://127.0.0.1:${port}` } as unknown as NodeJS.ProcessEnv));
  try {
    assert.deepEqual(await getData({ accessToken: TOKEN, id: "t1" }), { answer: 42 });
    await getData({ id: "t1" });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  for (const r of seen) {
    const url = new URL(r.url, "http://x");
    assert.equal(url.pathname, "/data");
    assert.deepEqual([...url.searchParams.keys()], ["id"]);
    assert.ok(!r.url.includes(TOKEN));
  }
  assert.equal(seen[0].headers.authorization, TOKEN);
  assert.equal(seen[1].headers.authorization, undefined);
});
