// I4: the console's real relay routes (pages/api/view/form.ts, data.ts and
// compile.ts), over HTTP, driven the way a browser and the real View
// (l0000-view >= 0.6.2, lib/api.ts) drive them, against a fake api that
// answers as the strict api does: a read through a connection without
// X-Caller-Identity is refused `caller-rejected`, and an L0176 compile is
// system-signed only for a verified Graffiticode frontend (graffiticode
// packages/api/src/preview-context.js: no identity, no preview context and no
// gateway identity; another installation's, Policy's `no-system-connection`).
//
// The View's side of the contract (it fetches the relay only on its trusted
// origin, with the user's token as Authorization and the item's generations)
// is tested in graffiticode languages/l0000/packages/view.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { configFromEnv, setCoreConfig } from '@graffiticode-app/core/config';
import { setIdentityTokenProvider } from '@graffiticode-app/core/identity-token';
import { resetApiIdentityCache } from '@graffiticode-app/core/lib/api-identity';
import formHandler from '../pages/api/view/form';
import dataHandler from '../pages/api/view/data';
import compileHandler from '../pages/api/view/compile';
import signHandler from '../pages/api/view/sign';
import { ATTESTED_COMPILE_LIMIT_BYTES, ATTESTED_SIGN_LIMIT_BYTES } from '@graffiticode-app/core/lib/attested-view';

// The console's identity token, and another installation's frontend's.
const CONSOLE_TOKEN = 'console-id-token';
const OTHER_TOKEN = 'alpha-frontend-id-token';

const LANG_FORM = 'https://l0176.example.test/form';
let apiServer: Server;
let consoleServer: Server;
let api = '';
let consoleUrl = '';
const seen: { path: string; query: Record<string, string>; identity?: string; authorization?: string; storageType?: string; body?: any }[] = [];

const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
};

// Bytes each console route read from its request body, and the status it
// answered, by path.
const bodyRead: Record<string, number> = {};
const answered: Record<string, number> = {};

// Just enough of Next's API route request and response.
const nextAdapter = (handler: (req: any, res: any) => Promise<void>) => (req: IncomingMessage, raw: ServerResponse) => {
  // Counts what the handler reads: a 'data' listener sees exactly the chunks
  // the stream delivers while it flows, and nothing once the handler pauses it.
  const path = new URL(req.url ?? '/', 'http://placeholder').pathname;
  bodyRead[path] = 0;
  const count = (chunk: Buffer) => { bodyRead[path] += chunk.length; };
  req.on('data', count);
  raw.on('finish', () => { answered[path] = raw.statusCode; });
  const url = new URL(req.url ?? '/', 'http://placeholder');
  const query: Record<string, string | string[]> = {};
  for (const name of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(name);
    query[name] = all.length > 1 ? all : all[0];
  }
  Object.assign(req, { query });
  const res = Object.assign(raw, {
    status(code: number) { raw.statusCode = code; return res; },
    send(body: string) { raw.end(body); return res; },
    json(body: unknown) { raw.setHeader('Content-Type', 'application/json'); raw.end(JSON.stringify(body)); return res; },
  });
  handler(req, res).catch(() => { raw.statusCode = 500; raw.end(); });
};

before(async () => {
  apiServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://placeholder');
    const identity = req.headers['x-caller-identity'] as string | undefined;
    let body: any;
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    seen.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), identity, authorization: req.headers.authorization, storageType: req.headers['x-graffiticode-storage-type'] as string | undefined, body });
    if (url.pathname === '/preview/sign') {
      // Stateless: the system session signs only for a verified Graffiticode frontend.
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(identity === CONSOLE_TOKEN ? { request: { signature: '$02$signed' } } : { signing: { unsigned: identity ? 'no-system-connection' : 'no-gateway-identity', message: 'unsigned' } }));
      return;
    }
    if (url.pathname === '/compile') {
      // An L0176 recompile: system-signed for a verified Graffiticode
      // frontend only. No identity: no context, no gateway identity, unsigned.
      // Another installation's: Policy refuses its system session.
      const signed = identity === CONSOLE_TOKEN;
      const refusal = identity === OTHER_TOKEN ? 'no-system-connection' : identity ? null : 'no-gateway-identity';
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'success', data: { signed, ...(refusal ? { refusal } : {}) } }));
      return;
    }
    if (url.pathname === '/form') {
      // As routes/form.js: the language's form, with the api's own /data as `url`.
      const data = new URLSearchParams({ id: url.searchParams.get('id') ?? '', access_token: url.searchParams.get('access_token') ?? '', connection: url.searchParams.get('connection') ?? '', generations: '@L0176=rust-1' });
      const target = new URLSearchParams({ id: url.searchParams.get('id') ?? '', connection: url.searchParams.get('connection') ?? '', origin: url.searchParams.get('origin') ?? '', access_token: url.searchParams.get('access_token') ?? '', url: `http://${req.headers.host}/data?${data}` });
      res.writeHead(302, { Location: `${LANG_FORM}?${target}` }).end();
      return;
    }
    if (url.pathname === '/data') {
      if (url.searchParams.get('connection') && !identity) {
        res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'error', error: { code: 403, reason: 'caller-rejected', message: 'a service identity is required' }, data: null }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'success', data: { generations: url.searchParams.get('generations') } }));
      return;
    }
    res.writeHead(404).end();
  });
  api = await listen(apiServer);
  const form = nextAdapter(formHandler);
  const data = nextAdapter(dataHandler);
  const compile = nextAdapter(compileHandler);
  const sign = nextAdapter(signHandler);
  consoleServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://placeholder').pathname;
    if (path === '/api/view/form') return form(req, res);
    if (path === '/api/view/data') return data(req, res);
    if (path === '/api/view/compile') return compile(req, res);
    if (path === '/api/view/sign') return sign(req, res);
    res.writeHead(404).end();
  });
  consoleUrl = await listen(consoleServer);
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, GC_API_ATTESTATION: 'on' } as unknown as NodeJS.ProcessEnv));
  // The form route names its own origin from the installation's hosts.
  process.env.CONSOLE_URL = consoleUrl;
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => CONSOLE_TOKEN);
});

after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  await new Promise<void>(resolve => apiServer.close(() => resolve()));
  await new Promise<void>(resolve => consoleServer.close(() => resolve()));
});

test('strict: a connection view opened through the console renders as the real View loads it', async () => {
  seen.length = 0;
  // The iframe's URL (lib/form-url.ts), opened by the browser.
  const open = await fetch(`${consoleUrl}/api/view/form?${new URLSearchParams({ lang: '0176', id: 'task-1', access_token: 'user-token', origin: consoleUrl, connection: 'conn-1' })}`, { redirect: 'manual' });
  assert.equal(open.status, 302);
  assert.equal(open.headers.get('cache-control'), 'no-store');
  const page = new URL(open.headers.get('location') ?? '');
  assert.equal(`${page.origin}${page.pathname}`, LANG_FORM);
  const relay = new URL(page.searchParams.get('url') ?? '');
  assert.equal(`${relay.origin}${relay.pathname}`, `${new URL(consoleUrl).origin}/api/view/data`);
  assert.equal(relay.searchParams.get('generations'), '@L0176=rust-1');
  assert.equal(relay.searchParams.has('access_token'), false);

  // The View's request, as l0000-view lib/api.ts makes it: its own query, the
  // token as Authorization, cross-origin (a preflight first).
  const preflight = await fetch(`${relay.origin}${relay.pathname}`, { method: 'OPTIONS', headers: { Origin: LANG_FORM, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/);
  const query = new URLSearchParams({ id: 'task-1', connection: 'conn-1', generations: relay.searchParams.get('generations') ?? '' });
  const load = await fetch(`${relay.origin}${relay.pathname}?${query}`, { headers: { Authorization: 'user-token', Origin: LANG_FORM } });
  assert.equal(load.status, 200);
  assert.equal(load.headers.get('access-control-allow-origin'), '*');
  assert.equal(load.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await load.json()).data, { generations: '@L0176=rust-1' });

  const [formCall, dataCall] = seen;
  assert.equal(formCall.identity, 'console-id-token');
  assert.deepEqual([dataCall.path, dataCall.identity, dataCall.authorization], ['/data', 'console-id-token', 'user-token']);
  assert.deepEqual(dataCall.query, { id: 'task-1', connection: 'conn-1', generations: '@L0176=rust-1' });
});

test('strict: the same read from the browser to the api is refused', async () => {
  const res = await fetch(`${api}/data?${new URLSearchParams({ id: 'task-1', connection: 'conn-1', generations: '@L0176=rust-1' })}`, { headers: { Authorization: 'user-token' } });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.reason, 'caller-rejected');
});

test('a preview without a connection opens and loads through the relay too', async () => {
  seen.length = 0;
  const open = await fetch(`${consoleUrl}/api/view/form?${new URLSearchParams({ lang: '0176', id: 'task-2', access_token: 'user-token', origin: consoleUrl })}`, { redirect: 'manual' });
  assert.equal(open.status, 302);
  const relay = new URL(new URL(open.headers.get('location') ?? '').searchParams.get('url') ?? '');
  assert.equal(relay.pathname, '/api/view/data');
  assert.equal(relay.searchParams.has('access_token'), false);
  const load = await fetch(`${relay.origin}${relay.pathname}?${new URLSearchParams({ id: 'task-2' })}`, { headers: { Authorization: 'user-token' } });
  assert.equal(load.status, 200);
  assert.deepEqual(seen.map(s => [s.path, s.identity]), [['/form', CONSOLE_TOKEN], ['/data', CONSOLE_TOKEN]]);
});

// The View's recompile after an edit (l0000-view lib/api.ts postApiCompile).
const recompile = (headers: Record<string, string>, body: unknown) => fetch(`${consoleUrl}/api/view/compile`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: LANG_FORM, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('strict: a recompile through the relay is system-signed as Graffiticode, with the user\'s token', async () => {
  seen.length = 0;
  const preflight = await fetch(`${consoleUrl}/api/view/compile`, { method: 'OPTIONS', headers: { Origin: LANG_FORM, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,x-graffiticode-storage-type' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-graffiticode-storage-type/);
  const res = await recompile({ Authorization: 'user-token', 'x-graffiticode-storage-type': 'persistent' }, { id: 'task-2', data: { cells: { A1: '1' } }, generation: 'g158' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual((await res.json()).data, { signed: true });
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].path, seen[0].identity, seen[0].authorization, seen[0].storageType], ['/compile', CONSOLE_TOKEN, 'user-token', 'persistent']);
  assert.deepEqual(seen[0].body, { id: 'task-2', data: { cells: { A1: '1' } }, generation: 'g158' });
});

test('strict: the same recompile from the browser to the api is not system-signed', async () => {
  const res = await fetch(`${api}/compile`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'user-token' }, body: JSON.stringify({ id: 'task-2', data: {} }) });
  assert.deepEqual((await res.json()).data, { signed: false, refusal: 'no-gateway-identity' });
});

test('strict: another installation\'s frontend is refused system signing', async () => {
  // What alpha's frontend would send: its own identity, never Graffiticode's.
  const res = await fetch(`${api}/compile`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'user-token', 'X-Caller-Identity': OTHER_TOKEN }, body: JSON.stringify({ id: 'task-2', data: {} }) });
  assert.deepEqual((await res.json()).data, { signed: false, refusal: 'no-system-connection' });
});

test('a recompile passes only the View\'s fields and headers, and never a caller\'s identity', async () => {
  seen.length = 0;
  await recompile({ Authorization: 'user-token', 'X-Caller-Identity': OTHER_TOKEN, 'x-graffiticode-storage-type': 'other' }, { id: 'task-2', data: { a: 1 }, connectionId: 'conn-1', idempotencyKey: 'k', item: { lang: '0176' } });
  assert.deepEqual(seen[0].body, { id: 'task-2', data: { a: 1 } });
  assert.equal(seen[0].identity, CONSOLE_TOKEN);
  assert.equal(seen[0].storageType, undefined);
});

test('a recompile is refused unless it is a JSON POST with an id, within the size limit', async () => {
  seen.length = 0;
  assert.equal((await fetch(`${consoleUrl}/api/view/compile`)).status, 405);
  assert.equal((await recompile({ 'Content-Type': 'text/plain' }, { id: 'task-2' })).status, 415);
  assert.equal((await recompile({}, 'not json')).status, 400);
  assert.equal((await recompile({}, { data: {} })).status, 400);
  assert.equal((await recompile({}, [{ id: 'task-2' }])).status, 400);
  assert.equal((await recompile({}, { id: 'task-2', data: 'x' })).status, 400);
  assert.equal((await recompile({}, { id: 'task-2', data: { big: 'x'.repeat(4 * 1024 * 1024) } })).status, 413);
  assert.deepEqual(seen, []);
});

test('the routes refuse other methods and views without an id', async () => {
  assert.equal((await fetch(`${consoleUrl}/api/view/data?id=task-1&connection=conn-1`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${consoleUrl}/api/view/data?connection=conn-1`)).status, 400);
  assert.equal((await fetch(`${consoleUrl}/api/view/form?lang=0176&connection=conn-1`, { redirect: 'manual' })).status, 400);
});

test('strict: L0176\'s signing through the relay is attested and carries the user\'s token; only the activity passes', async () => {
  seen.length = 0;
  const preflight = await fetch(`${consoleUrl}/api/view/sign`, { method: 'OPTIONS', headers: { Origin: LANG_FORM, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/);
  const res = await fetch(`${consoleUrl}/api/view/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'user-token', Origin: LANG_FORM, 'X-Caller-Identity': 'forged' },
    body: JSON.stringify({ activity: { type: 'questions', data: { questions: [] }, signing: { unsigned: 'x' } }, connectionId: 'conn-1' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await res.json(), { request: { signature: '$02$signed' } });
  assert.deepEqual([seen[0].path, seen[0].identity, seen[0].authorization], ['/preview/sign', CONSOLE_TOKEN, 'user-token']);
  assert.deepEqual(seen[0].body, { activity: { type: 'questions', data: { questions: [] } } });
});

test('strict: the same signing from the browser to the api is unsigned', async () => {
  const res = await fetch(`${api}/preview/sign`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ activity: { type: 'questions', data: {} } }) });
  assert.equal((await res.json()).signing.unsigned, 'no-gateway-identity');
});

test('signing is refused unless it is a JSON POST with an activity', async () => {
  seen.length = 0;
  const post = (headers: Record<string, string>, body: string) => fetch(`${consoleUrl}/api/view/sign`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
  assert.equal((await fetch(`${consoleUrl}/api/view/sign`)).status, 405);
  assert.equal((await post({ 'Content-Type': 'text/plain' }, '{"activity":{}}')).status, 415);
  assert.equal((await post({}, 'not json')).status, 400);
  assert.equal((await post({}, '{"activity":[]}')).status, 400);
  assert.deepEqual(seen, []);
});

// A body streamed in 64 KiB chunks with no Content-Length (chunked
// transfer-encoding), as long as the server keeps reading.
const CHUNK = 64 * 1024;
// The server answers 413 and closes the connection without reading the rest,
// so the client may see the 413 or, still writing, a reset after it.
const postChunked = (path: string, total: number) => new Promise<{ status: number | 'reset' }>((resolve, reject) => {
  const url = new URL(path, consoleUrl);
  const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } });
  let sent = 0;
  let answered = false;
  req.on('response', res => { answered = true; res.resume(); resolve({ status: res.statusCode ?? 0 }); });
  // Once the server answers and closes, writes fail: that is the point.
  req.on('error', (err: NodeJS.ErrnoException) => {
    if (answered) return;
    if (err.code === 'EPIPE' || err.code === 'ECONNRESET') resolve({ status: 'reset' });
    else reject(err);
  });
  const write = () => {
    while (sent < total) {
      sent += CHUNK;
      if (!req.write(Buffer.alloc(CHUNK, 0x20))) {
        req.once('drain', write);
        return;
      }
    }
    req.end();
  };
  write();
});

for (const [label, path, limit] of [
  ['recompile', '/api/view/compile', ATTESTED_COMPILE_LIMIT_BYTES],
  ['signing', '/api/view/sign', ATTESTED_SIGN_LIMIT_BYTES],
] as const) {
  test(`a chunked ${label} body over the limit, with no Content-Length, is refused without being read past it`, async () => {
    seen.length = 0;
    const { status } = await postChunked(path, 5 * 1024 * 1024);
    assert.ok(status === 413 || status === 'reset', String(status));
    assert.equal(answered[path], 413);
    assert.ok(bodyRead[path] <= limit + CHUNK, `read ${bodyRead[path]} of a ${limit}-byte limit`);
    assert.deepEqual(seen, []);
  });
}

// I4 option C: on a staged candidate's own tag URL, the relay names that tag,
// the origin the console page gives the View; nothing else in the request can.
const getWithHost = (path: string, headers: Record<string, string>) => new Promise<{ status: number; location: string }>((resolve, reject) => {
  const target = new URL(consoleUrl);
  const req = httpRequest({ host: target.hostname, port: target.port, path, method: 'GET', headers }, res => {
    res.resume();
    resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? '') });
  });
  req.on('error', reject);
  req.end();
});

test('a candidate reached at its own tag relays through that tag; no other Host, X-Forwarded-Host or query does', async () => {
  const saved = { K_SERVICE: process.env.K_SERVICE, K_REVISION: process.env.K_REVISION, GC_CANDIDATE_TAG_DOMAIN: process.env.GC_CANDIDATE_TAG_DOMAIN };
  const tagHost = 'rmxzzzzz1-abc123---console-cfdwwd7ega-uc.a.run.app';
  Object.assign(process.env, { K_SERVICE: 'console', K_REVISION: 'console-rmxzzzzz1-abc123', GC_CANDIDATE_TAG_DOMAIN: 'console-cfdwwd7ega-uc.a.run.app' });
  try {
    const relayOf = async (headers: Record<string, string>, origin: string) => {
      const open = await getWithHost(`/api/view/form?${new URLSearchParams({ lang: '0176', id: 'task-2', access_token: 'user-token', origin })}`, headers);
      assert.equal(open.status, 302);
      const page = new URL(open.location);
      const relay = new URL(page.searchParams.get('url') ?? '');
      return { relay: `${relay.origin}${relay.pathname}`, origin: page.searchParams.get('origin') };
    };
    const tag = `https://${tagHost}`;
    // At the tag: the View's parent (the page at the tag) and its relay agree.
    assert.deepEqual(await relayOf({ Host: tagHost }, tag), { relay: `${tag}/api/view/data`, origin: tag });
    assert.deepEqual(await relayOf({ Host: tagHost, 'X-Forwarded-Host': 'evil.example', Origin: 'https://evil.example' }, tag), { relay: `${tag}/api/view/data`, origin: tag });
    // Anywhere else: the console's public origin, whatever else the request says.
    const pub = new URL(consoleUrl).origin;
    assert.equal((await relayOf({ Host: new URL(consoleUrl).host, 'X-Forwarded-Host': tagHost }, tag)).relay, `${pub}/api/view/data`);
    assert.equal((await relayOf({ Host: 'rmxothert-000000---console-cfdwwd7ega-uc.a.run.app' }, tag)).relay, `${pub}/api/view/data`);
    assert.equal((await relayOf({ Host: 'evil.example' }, `https://${tagHost}`)).relay, `${pub}/api/view/data`);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
