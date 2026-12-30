// B1 correlation (core lib/relay-correlation.ts): the console's /api/view/form
// and /api/view/data answer every request with a fresh relay key, which names
// the api attempt each of them makes; no other console route opts in. Over
// HTTP, against a loopback fake api.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { configFromEnv, setCoreConfig } from '@graffiticode-app/core/config';
import { setIdentityTokenProvider } from '@graffiticode-app/core/identity-token';
import { resetApiIdentityCache } from '@graffiticode-app/core/lib/api-identity';
import { setCorrelationForTest } from '@graffiticode-app/core/lib/relay-correlation';
import formHandler from '../pages/api/view/form';
import dataHandler from '../pages/api/view/data';
import compileHandler from '../pages/api/view/compile';
import signHandler from '../pages/api/view/sign';
import legacyDataHandler from '../pages/api/data/[id]';

const KEY_RE = /^[A-Za-z0-9_-]{22}$/;
const LANG_FORM = 'https://l0176.example.test/form';
let apiServer: Server;
let consoleServer: Server;
let api = '';
let consoleUrl = '';
let apiDown = false;
let seen: { path: string; attempt?: string; relay?: string }[] = [];
let lines: any[] = [];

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
  if (url.pathname.startsWith('/api/data/')) query.id = url.pathname.slice('/api/data/'.length);
  Object.assign(req, { query });
  const res = Object.assign(raw, {
    status(code: number) { raw.statusCode = code; return res; },
    send(body: string) { raw.end(body); return res; },
    json(body: unknown) { raw.setHeader('Content-Type', 'application/json'); raw.end(JSON.stringify(body)); return res; },
    redirect(location: string) { raw.statusCode = 307; raw.setHeader('Location', location); raw.end(); return res; },
  });
  handler(req, res).catch(() => { raw.statusCode = 500; raw.end(); });
};

before(async () => {
  apiServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://placeholder');
    seen.push({ path: url.pathname, attempt: req.headers['x-graffiticode-attempt-id'] as string | undefined, relay: req.headers['x-graffiticode-relay-id'] as string | undefined });
    if (apiDown) { req.socket.destroy(); return; }
    if (url.pathname === '/form') {
      const data = `http://${req.headers.host}/data?${new URLSearchParams({ id: url.searchParams.get('id') ?? '' })}`;
      res.writeHead(302, { Location: `${LANG_FORM}?${new URLSearchParams({ id: url.searchParams.get('id') ?? '', url: data })}`, 'X-Request-Id': '11111111-2222-4333-8444-555555555555' }).end();
      return;
    }
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"success","data":{}}'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Request-Id': '11111111-2222-4333-8444-555555555555' }).end('{"status":"success","data":{}}');
  });
  api = await listen(apiServer);
  const routes: Record<string, ReturnType<typeof nextAdapter>> = {
    '/api/view/form': nextAdapter(formHandler),
    '/api/view/data': nextAdapter(dataHandler),
    '/api/view/compile': nextAdapter(compileHandler),
    '/api/view/sign': nextAdapter(signHandler),
  };
  const legacyData = nextAdapter(legacyDataHandler);
  consoleServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://placeholder').pathname;
    if (routes[path]) return routes[path](req, res);
    if (path.startsWith('/api/data/')) return legacyData(req, res);
    res.writeHead(404).end();
  });
  consoleUrl = await listen(consoleServer);
  setCoreConfig(configFromEnv({ GRAFFITICODE_API_URL: api, GC_API_ATTESTATION: 'on' } as unknown as NodeJS.ProcessEnv));
  process.env.CONSOLE_URL = consoleUrl;
});

after(async () => {
  setCoreConfig(null);
  setIdentityTokenProvider(null);
  setCorrelationForTest();
  apiServer.closeAllConnections();
  await new Promise<void>(resolve => apiServer.close(() => resolve()));
  await new Promise<void>(resolve => consoleServer.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  lines = [];
  apiDown = false;
  resetApiIdentityCache();
  setIdentityTokenProvider(async () => 'console-id-token');
  setCorrelationForTest({ log: line => lines.push(JSON.parse(line)) });
});

const relayOf = (res: Response) => res.headers.get('x-graffiticode-relay-id');

test('form and data: each answer has a fresh relay key, which names its one api attempt', async () => {
  const form = await fetch(`${consoleUrl}/api/view/form?id=task-1&lang=0176`, { redirect: 'manual' });
  const data = await fetch(`${consoleUrl}/api/view/data?id=task-1`);
  assert.equal(form.status, 302);
  assert.equal(data.status, 200);
  const [rf, rd] = [relayOf(form), relayOf(data)];
  assert.match(rf ?? '', KEY_RE);
  assert.match(rd ?? '', KEY_RE);
  assert.notEqual(rf, rd);
  assert.deepEqual(lines.map(l => [l.route, l.relay, l.outcome]), [['form', rf, 'relayed'], ['data', rd, 'relayed']]);
  assert.deepEqual(seen.map(s => s.attempt), lines.map(l => l.attempt));
  assert.ok(seen.every(s => s.relay === undefined), 'the relay key goes only to the browser');
  assert.ok(!(form.headers.get('location') ?? '').includes(lines[0].attempt), 'the attempt key goes only to the api');
});

test('every answer carries one, refusals included', async () => {
  const answers = [
    await fetch(`${consoleUrl}/api/view/form?id=task-1&id=task-2`, { redirect: 'manual' }), // 400: repeated
    await fetch(`${consoleUrl}/api/view/form?lang=0176`, { redirect: 'manual' }), // 400: no id
    await fetch(`${consoleUrl}/api/view/form?id=task-1`, { method: 'POST' }), // 405
    await fetch(`${consoleUrl}/api/view/data?id=task-1`, { method: 'OPTIONS' }), // 204
    await fetch(`${consoleUrl}/api/view/data?id=task-1`, { method: 'PUT' }), // 405
  ];
  apiDown = true;
  answers.push(await fetch(`${consoleUrl}/api/view/form?id=task-1`, { redirect: 'manual' })); // 502
  answers.push(await fetch(`${consoleUrl}/api/view/data?id=task-1`)); // 502
  assert.deepEqual(answers.map(a => a.status), [400, 400, 405, 204, 405, 502, 502]);
  const keys = answers.map(relayOf);
  assert.ok(keys.every(k => KEY_RE.test(k ?? '')));
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(lines.map(l => l.outcome), ['network', 'network'], 'the failed attempts are recorded');
});

test("a browser's own keys are never taken or forwarded", async () => {
  const forged = { 'X-Graffiticode-Relay-Id': 'BrowserRelayBrowserRel', 'X-Graffiticode-Attempt-Id': 'BrowserAttemptBrowserA' };
  const data = await fetch(`${consoleUrl}/api/view/data?id=task-1`, { headers: forged });
  assert.notEqual(relayOf(data), forged['X-Graffiticode-Relay-Id']);
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0].attempt, forged['X-Graffiticode-Attempt-Id']);
  assert.equal(seen[0].relay, undefined);
  assert.ok(lines.every(l => !JSON.stringify(l).includes('Browser')));
});

test('no other console route opts in: no relay key, no attempt key, no line', async () => {
  const compile = await fetch(`${consoleUrl}/api/view/compile`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"task-1","data":{}}' });
  const sign = await fetch(`${consoleUrl}/api/view/sign`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"activity":{"type":"x","data":{}}}' });
  const legacy = await fetch(`${consoleUrl}/api/data/task-1`);
  assert.deepEqual([compile.status, sign.status, legacy.status], [200, 200, 200]);
  assert.ok([compile, sign, legacy].every(a => relayOf(a) === null));
  assert.equal(seen.length, 3);
  assert.ok(seen.every(s => s.attempt === undefined));
  assert.deepEqual(lines, []);
});
