// I6: the console's legacy view links (pages/api/form/[id].ts and
// pages/api/data/[id].ts), over HTTP, against a fake api that answers as the
// strict api does: an L0176 item's data is system-signed only for a request
// carrying a frontend's identity (graffiticode packages/api/src/
// preview-context.js), and /form redirects to the language's form with the
// api's own /data as its `url` (routes/form.js).
//
// These routes used to redirect the browser to the api, unattested. They now
// open through the console's attesting relay, as every console preview does
// (FormIFrame, lib/form-url.ts), so the View and the L0176 Form load,
// recompile and sign through the console (tested in attested-view-routes).
// Only while the console attests itself: with GC_API_ATTESTATION off they
// redirect to the api as they did before (the last tests here).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { configFromEnv, setCoreConfig } from '@graffiticode-app/core/config';
import { setIdentityTokenProvider } from '@graffiticode-app/core/identity-token';
import { resetApiIdentityCache } from '@graffiticode-app/core/lib/api-identity';
import legacyFormHandler from '../pages/api/form/[id]';
import legacyDataHandler from '../pages/api/data/[id]';

const CONSOLE_TOKEN = 'console-id-token';
const LANG_FORM = 'https://l0176.example.test/form';
let apiServer: Server;
let consoleServer: Server;
let api = '';
let consoleUrl = '';
const seen: { path: string; query: Record<string, string>; identity?: string; authorization?: string }[] = [];

const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
};

// Next's API route request and response, and its dynamic segment as `id`.
const nextAdapter = (handler: (req: any, res: any) => Promise<void>, id: string) => (req: IncomingMessage, raw: ServerResponse) => {
  const url = new URL(req.url ?? '/', 'http://placeholder');
  const query: Record<string, string | string[]> = { id };
  for (const name of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(name);
    query[name] = all.length > 1 ? all : all[0];
  }
  Object.assign(req, { query });
  const res = Object.assign(raw, {
    status(code: number) { raw.statusCode = code; return res; },
    send(body: string) { raw.end(body); return res; },
    json(body: unknown) { raw.setHeader('Content-Type', 'application/json'); raw.end(JSON.stringify(body)); return res; },
    // Next's res.redirect: 307 unless a status is given.
    redirect(a: number | string, b?: string) { raw.statusCode = typeof a === 'number' ? a : 307; raw.setHeader('Location', typeof a === 'number' ? b ?? '' : a); raw.end(); return res; },
  });
  handler(req, res).catch(() => { raw.statusCode = 500; raw.end(); });
};

before(async () => {
  apiServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://placeholder');
    const identity = req.headers['x-caller-identity'] as string | undefined;
    seen.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), identity, authorization: req.headers.authorization });
    if (url.pathname === '/form') {
      const data = new URLSearchParams({ id: url.searchParams.get('id') ?? '', access_token: url.searchParams.get('access_token') ?? '', generations: '@L0176=rust-1' });
      const target = new URLSearchParams({ id: url.searchParams.get('id') ?? '', origin: url.searchParams.get('origin') ?? '', url: `http://${req.headers.host}/data?${data}` });
      res.writeHead(302, { Location: `${LANG_FORM}?${target}` }).end();
      return;
    }
    if (url.pathname === '/data') {
      // Strict: an L0176 item is system-signed only with a frontend's identity.
      const signed = identity === CONSOLE_TOKEN;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'success', data: signed ? { type: 'questions', request: { signed: true } } : { type: 'questions', signing: { unsigned: 'no-system-session' } } }));
      return;
    }
    res.writeHead(404).end();
  });
  api = await listen(apiServer);
  consoleServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://placeholder').pathname;
    const form = path.match(/^\/api\/form\/([^/]+)$/);
    if (form) return nextAdapter(legacyFormHandler, decodeURIComponent(form[1]))(req, res);
    const data = path.match(/^\/api\/data\/([^/]+)$/);
    if (data) return nextAdapter(legacyDataHandler, decodeURIComponent(data[1]))(req, res);
    res.writeHead(404).end();
  });
  consoleUrl = await listen(consoleServer);
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, GC_API_ATTESTATION: 'on' } as unknown as NodeJS.ProcessEnv));
  process.env.CONSOLE_URL = consoleUrl;
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => CONSOLE_TOKEN);
});

after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  apiServer.closeAllConnections();
  consoleServer.closeAllConnections();
  await new Promise<void>(resolve => apiServer.close(() => resolve()));
  await new Promise<void>(resolve => consoleServer.close(() => resolve()));
});

test('strict: a legacy /api/form/<id> link opens through the console relay, attested, the View pointed back at the console', async () => {
  seen.length = 0;
  const res = await fetch(`${consoleUrl}/api/form/task-1?token=user-token`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const page = new URL(res.headers.get('location') ?? '');
  assert.equal(`${page.origin}${page.pathname}`, LANG_FORM);
  // The View trusts the relay on its ?origin= (l0000-view dataSourceFor; l0176-view signRelayFor).
  assert.equal(page.searchParams.get('origin'), new URL(consoleUrl).origin);
  const relay = new URL(page.searchParams.get('url') ?? '');
  assert.equal(`${relay.origin}${relay.pathname}`, `${new URL(consoleUrl).origin}/api/view/data`);
  assert.equal(relay.searchParams.get('generations'), '@L0176=rust-1');
  assert.equal(relay.searchParams.has('access_token'), false, 'the token never goes into the relay URL');
  assert.deepEqual(seen.map(s => [s.path, s.identity]), [['/form', CONSOLE_TOKEN]]);
  assert.equal(seen[0].query.access_token, 'user-token');
  assert.equal(seen[0].query.origin, new URL(consoleUrl).origin);
});

test('strict: a legacy /api/data/<id> read is attested, and its L0176 data comes back signed', async () => {
  seen.length = 0;
  const res = await fetch(`${consoleUrl}/api/data/task-1?access_token=user-token`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual((await res.json()).data, { type: 'questions', request: { signed: true } });
  assert.deepEqual(seen.map(s => [s.path, s.identity]), [['/data', CONSOLE_TOKEN]]);
  assert.deepEqual(seen[0].query, { id: 'task-1', access_token: 'user-token' });
});

test('strict: the same read straight from a browser to the api is not signed', async () => {
  const res = await fetch(`${api}/data?id=task-1&access_token=user-token`);
  assert.deepEqual((await res.json()).data.signing, { unsigned: 'no-system-session' });
});

test('the legacy routes refuse other methods and a missing id, and pass nothing but the id and token', async () => {
  assert.equal((await fetch(`${consoleUrl}/api/data/task-1`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${consoleUrl}/api/form/task-1`, { method: 'POST' })).status, 405);
  seen.length = 0;
  await fetch(`${consoleUrl}/api/data/task-1?access_token=t&connection=c&refresh=1`);
  assert.deepEqual(seen[0].query, { id: 'task-1', access_token: 't' });
});

// GC_API_ATTESTATION off: the links are what they were before the relay.
const attestation = (on: boolean) => {
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, ...(on ? { GC_API_ATTESTATION: 'on' } : {}) } as unknown as NodeJS.ProcessEnv));
  resetApiIdentityCache();
};

test('off: a legacy /api/form/<id> link redirects to the api\'s own /form, as before the relay', async () => {
  attestation(false);
  try {
    seen.length = 0;
    const res = await fetch(`${consoleUrl}/api/form/task-1?token=user-token`, { redirect: 'manual' });
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('location'), `${api}/form?id=task-1&access_token=user-token`);
    assert.equal(seen.length, 0, 'the console fetches nothing');
    // The browser follows it: the language's form gets the api's own /data,
    // its generations unrewritten.
    const page = new URL((await fetch(res.headers.get('location') ?? '', { redirect: 'manual' })).headers.get('location') ?? '');
    const data = new URL(page.searchParams.get('url') ?? '');
    assert.equal(`${data.origin}${data.pathname}`, `${api}/data`);
    assert.equal(data.searchParams.get('generations'), '@L0176=rust-1');
    assert.equal(seen[0].identity, undefined);
    const bare = await fetch(`${consoleUrl}/api/form/task-1`, { redirect: 'manual' });
    assert.equal(bare.headers.get('location'), `${api}/form?id=task-1`);
  } finally {
    attestation(true);
  }
});

test('off: a legacy /api/data/<id> link redirects to the api\'s own /data, as before the relay', async () => {
  attestation(false);
  try {
    seen.length = 0;
    const res = await fetch(`${consoleUrl}/api/data/task-1?access_token=user-token`, { redirect: 'manual' });
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('location'), `${api}/data?id=task-1&access_token=user-token`);
    assert.equal(seen.length, 0, 'the console fetches nothing');
    assert.equal((await fetch(`${consoleUrl}/api/data/task-1`, { redirect: 'manual' })).headers.get('location'), `${api}/data?id=task-1`);
  } finally {
    attestation(true);
  }
});

// I4 option C: a legacy link opened on a staged candidate's own tag names that
// tag as both the View's ?origin= and its relay; no other Host or
// X-Forwarded-Host does.
test('a legacy /api/form/<id> link on a candidate\'s own tag relays through that tag only', async () => {
  const saved = { K_SERVICE: process.env.K_SERVICE, K_REVISION: process.env.K_REVISION, GC_CANDIDATE_TAG_DOMAIN: process.env.GC_CANDIDATE_TAG_DOMAIN };
  const tagHost = 'rmxzzzzz1-abc123---console-cfdwwd7ega-uc.a.run.app';
  const tag = `https://${tagHost}`;
  Object.assign(process.env, { K_SERVICE: 'console', K_REVISION: 'console-rmxzzzzz1-abc123', GC_CANDIDATE_TAG_DOMAIN: 'console-cfdwwd7ega-uc.a.run.app' });
  const open = (headers: Record<string, string>) => new Promise<{ origin: string | null; relay: string }>((resolve, reject) => {
    const target = new URL(consoleUrl);
    const req = httpRequest({ host: target.hostname, port: target.port, path: '/api/form/task-1?token=user-token', method: 'GET', headers }, res => {
      res.resume();
      const page = new URL(String(res.headers.location ?? ''));
      const relay = new URL(page.searchParams.get('url') ?? '');
      resolve({ origin: page.searchParams.get('origin'), relay: `${relay.origin}${relay.pathname}` });
    });
    req.on('error', reject);
    req.end();
  });
  try {
    assert.deepEqual(await open({ Host: tagHost }), { origin: tag, relay: `${tag}/api/view/data` });
    const pub = new URL(consoleUrl).origin;
    assert.deepEqual(await open({ Host: new URL(consoleUrl).host, 'X-Forwarded-Host': tagHost }), { origin: pub, relay: `${pub}/api/view/data` });
    assert.deepEqual(await open({ Host: 'evil.example' }), { origin: pub, relay: `${pub}/api/view/data` });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
