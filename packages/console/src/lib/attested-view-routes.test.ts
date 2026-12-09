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
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { configFromEnv, setCoreConfig } from '@graffiticode-app/core/config';
import { setIdentityTokenProvider } from '@graffiticode-app/core/identity-token';
import { resetApiIdentityCache } from '@graffiticode-app/core/lib/api-identity';
import formHandler from '../pages/api/view/form';
import dataHandler from '../pages/api/view/data';
import compileHandler from '../pages/api/view/compile';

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

// Just enough of Next's API route request and response.
const nextAdapter = (handler: (req: any, res: any) => Promise<void>) => (req: IncomingMessage, raw: ServerResponse) => {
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
  consoleServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://placeholder').pathname;
    if (path === '/api/view/form') return form(req, res);
    if (path === '/api/view/data') return data(req, res);
    if (path === '/api/view/compile') return compile(req, res);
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
