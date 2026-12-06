import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SnapCommandError, browserCaptureStore, captureOnce, captureWithResume, isTransient, memoryCaptureStore, runSnapCommand, snapCommandKey } from './snap-command';

const ok = (data: any) => ({ status: 200, body: { status: 'success', data, error: null } });
const refused = (status: number, reason: string) => ({ status, body: { status: 'error', error: { reason }, data: null } });
const completed = { commandId: 'c:1', outcome: 'completed', result: 'available', statusUrl: '/command/c%3A1' };
const pending = { commandId: 'c:1', outcome: 'pending', result: 'none', statusUrl: '/command/c%3A1' };
const noWait = { sleep: async () => {}, backoffMs: () => 0, pollMs: 0 };

test('the key names the item and the request, in the api\'s alphabet', () => {
  assert.equal(snapCommandKey('7vwaCAIyMNCJEzgIfyYY', '0b6f1c1e-9d2a-4c8e-8f3a-2a1d5b9c7e10'), 'snap:7vwaCAIyMNCJEzgIfyYY:0b6f1c1e-9d2a-4c8e-8f3a-2a1d5b9c7e10');
  assert.throws(() => snapCommandKey('bad id', 'u'));
  assert.throws(() => snapCommandKey('x'.repeat(190), 'u'));
});

test('a completed command answers once, with its outcome', async () => {
  const keys: string[] = [];
  const out = await runSnapCommand('snap:i:k1', { send: async k => { keys.push(k); return ok(completed); }, read: async () => assert.fail('no read'), ...noWait });
  assert.deepEqual(out, { commandId: 'c:1', outcome: 'completed', result: 'available' });
  assert.deepEqual(keys, ['snap:i:k1']);
});

test('a lost answer, a 429 and a 5xx are sent again under the same key', async () => {
  const answers = [{ status: 0, body: null }, refused(429, 'rate-limited'), refused(503, 'preflight-unavailable'), ok(completed)];
  const keys: string[] = [];
  const waits: number[] = [];
  const out = await runSnapCommand('snap:i:k1', {
    send: async k => { keys.push(k); return answers.shift()!; },
    read: async () => assert.fail('no read'),
    sleep: async ms => { waits.push(ms); },
  });
  assert.equal(out.outcome, 'completed');
  assert.deepEqual(keys, ['snap:i:k1', 'snap:i:k1', 'snap:i:k1', 'snap:i:k1']);
  assert.deepEqual(waits, [1000, 2000, 4000]);
});

test('a 200 whose body was lost is a lost answer, retried under the same key', async () => {
  const answers = [{ status: 200, body: null }, ok(completed)];
  const keys: string[] = [];
  await runSnapCommand('snap:i:k1', { send: async k => { keys.push(k); return answers.shift()!; }, read: async () => assert.fail('no read'), ...noWait });
  assert.deepEqual(keys, ['snap:i:k1', 'snap:i:k1']);
});

test('still unanswered after the attempts: an error that keeps the key, and no new key', async () => {
  const keys: string[] = [];
  await assert.rejects(
    runSnapCommand('snap:i:k1', { send: async k => { keys.push(k); return { status: 0, body: null }; }, read: async () => assert.fail('no read'), ...noWait, attempts: 3 }),
    (e: any) => e instanceof SnapCommandError && e.reason === 'unavailable' && e.status === 0 && e.unknown,
  );
  assert.deepEqual(keys, ['snap:i:k1', 'snap:i:k1', 'snap:i:k1']);
});

test('a refusal of the request is final: never retried', async () => {
  for (const [status, reason] of [[409, 'idempotency-key-reused'], [400, 'malformed']] as const) {
    let sends = 0;
    await assert.rejects(
      runSnapCommand('snap:i:k1', { send: async () => { sends++; return refused(status, reason); }, read: async () => assert.fail('no read'), ...noWait }),
      (e: any) => e instanceof SnapCommandError && e.reason === reason && e.status === status && !e.unknown,
    );
    assert.equal(sends, 1, `${status} ${reason}`);
  }
});

test('a pending command is read at its statusUrl until it finishes; transient reads are read again', async () => {
  const reads = [{ status: 0, body: null }, ok(pending), refused(503, 'unavailable'), ok(completed)];
  const urls: string[] = [];
  let sends = 0;
  const out = await runSnapCommand('snap:i:k1', {
    send: async () => { sends++; return ok(pending); },
    read: async url => { urls.push(url); return reads.shift()!; },
    ...noWait,
  });
  assert.equal(out.outcome, 'completed');
  assert.equal(sends, 1, 'a pending answer is read, not sent again');
  assert.deepEqual(urls, ['/command/c%3A1', '/command/c%3A1', '/command/c%3A1', '/command/c%3A1']);
});

test('a pending command past the deadline is reported pending, with its command', async () => {
  let t = 0;
  await assert.rejects(
    runSnapCommand('snap:i:k1', { send: async () => ok(pending), read: async () => ok(pending), sleep: async () => { t += 1000; }, now: () => t, pollMs: 1000, deadlineMs: 5000 }),
    (e: any) => e instanceof SnapCommandError && e.reason === 'pending' && e.commandId === 'c:1' && e.unknown,
  );
});

test('a failed or uncertain command is an error with its reason, not retried', async () => {
  const finishedBadly: any[] = [{ ...completed, outcome: 'failed', failure: { reason: 'stage-failed' } }, { ...completed, outcome: 'uncertain' }];
  for (const data of finishedBadly) {
    let sends = 0;
    await assert.rejects(
      runSnapCommand('snap:i:k1', { send: async () => { sends++; return ok(data); }, read: async () => assert.fail('no read'), ...noWait }),
      (e: any) => e instanceof SnapCommandError && e.commandId === 'c:1' && e.reason === (data.failure?.reason ?? data.outcome) && !e.unknown,
    );
    assert.equal(sends, 1);
  }
});

test('a refusal of the credentials stops the attempt but keeps the key: never retried, unknown', async () => {
  for (const [status, reason] of [[401, 'no-user'], [403, 'not-granted']] as const) {
    let sends = 0;
    await assert.rejects(
      runSnapCommand('snap:i:k1', { send: async () => { sends++; return refused(status, reason); }, read: async () => assert.fail('no read'), ...noWait }),
      (e: any) => e instanceof SnapCommandError && e.reason === reason && e.status === status && e.unknown,
    );
    assert.equal(sends, 1, `${status} ${reason}`);
  }
});

test('isTransient: only no answer, a lost or unverified body, 429 and 5xx', () => {
  assert.equal(isTransient({ status: 0, body: null }), true);
  assert.equal(isTransient({ status: 200, body: null }), true);
  assert.equal(isTransient(ok({ commandId: 'c:1' })), true, 'no outcome');
  assert.equal(isTransient(ok({ ...completed, outcome: 'done' })), true, 'an outcome the api never answers');
  assert.equal(isTransient(ok({ ...completed, statusUrl: 'https://elsewhere.test/x' })), true, 'a statusUrl off the command route');
  assert.equal(isTransient(ok({ ...completed, commandId: 42 })), true, 'no command id');
  assert.equal(isTransient({ status: 429, body: {} }), true);
  assert.equal(isTransient({ status: 502, body: {} }), true);
  assert.equal(isTransient(ok(completed)), false);
  assert.equal(isTransient(refused(403, 'not-granted')), false);
  assert.equal(isTransient(refused(409, 'idempotency-key-reused')), false);
});

test('captureOnce: a second request while one is in flight joins it; after it ends, a new one starts', async () => {
  let starts = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const start = async () => { starts++; await gate; return `run-${starts}`; };
  const first = captureOnce('item-a', start);
  const second = captureOnce('item-a', start);
  const other = captureOnce('item-b', async () => 'b');
  release();
  assert.equal(await first, 'run-1');
  assert.equal(await second, 'run-1');
  assert.equal(await other, 'b');
  assert.equal(starts, 1);
  assert.equal(await captureOnce('item-a', start), 'run-2');
});

test('captureOnce: a failed capture frees the item for a new request', async () => {
  await assert.rejects(captureOnce('item-c', async () => { throw new Error('boom'); }));
  assert.equal(await captureOnce('item-c', async () => 'again'), 'again');
});

// A stand-in api: a key names one command; the same key answers that command
// again (pending until `finish`), a new key makes another. `commands` counts
// what was admitted, the duplicate the review reproduced.
const fakeApi = () => {
  const byKey = new Map<string, { commandId: string; outcome: string }>();
  let done = false;
  const api = {
    commands: 0,
    sent: [] as { key: string; taskId: string }[],
    answer: (c: { commandId: string; outcome: string }) => ok({ ...c, result: c.outcome === 'completed' ? 'available' : 'none', statusUrl: `/command/${encodeURIComponent(c.commandId)}` }),
    send: async (key: string, taskId: string) => {
      api.sent.push({ key, taskId });
      if (!byKey.has(key)) byKey.set(key, { commandId: `c:${++api.commands}`, outcome: done ? 'completed' : 'pending' });
      return api.answer(byKey.get(key)!);
    },
    read: async (url: string) => api.answer([...byKey.values()].find(c => url.endsWith(encodeURIComponent(c.commandId)))!),
    // Completes every command, and any admitted from now on.
    finish: () => { done = true; for (const c of byKey.values()) c.outcome = 'completed'; },
  };
  return api;
};

const prepared = () => {
  let n = 0;
  return { count: () => n, prepare: async () => ({ taskId: `task-${++n}`, key: `snap:item:k${n}` }) };
};

test('regression: a click after a pending timeout resumes the same task and key; no second command', async () => {
  const api = fakeApi();
  const store = memoryCaptureStore();
  const p = prepared();
  let t = 0;
  const run = (deadlineMs: number) => (c: any, onCommand: any) => runSnapCommand(c.key, {
    send: k => api.send(k, c.taskId), read: url => api.read(url), onCommand,
    sleep: async () => { t += 1000; }, now: () => t, pollMs: 1000, deadlineMs,
  });
  await assert.rejects(captureWithResume('u:item', { store, prepare: p.prepare, run: run(3000) }), (e: any) => e.reason === 'pending' && e.unknown);
  assert.deepEqual(store.get('u:item'), { taskId: 'task-1', key: 'snap:item:k1', commandId: 'c:1', statusUrl: '/command/c%3A1' });
  api.finish();
  const out = await captureWithResume('u:item', { store, prepare: p.prepare, run: run(3000) });
  assert.equal(out.outcome, 'completed');
  assert.equal(api.commands, 1, 'one command, not two');
  assert.equal(p.count(), 1, 'the task was prepared once');
  assert.deepEqual(api.sent.map(s => s.key), ['snap:item:k1', 'snap:item:k1']);
  assert.deepEqual(api.sent.map(s => s.taskId), ['task-1', 'task-1']);
  assert.equal(store.get('u:item'), null, 'a final answer frees the item for a new key');
  await captureWithResume('u:item', { store, prepare: p.prepare, run: async (c: any) => { assert.equal(c.key, 'snap:item:k2'); return { commandId: 'c:2', outcome: 'completed', result: 'available' }; } });
});

test('regression: a click after a lost answer resumes the same key', async () => {
  const api = fakeApi();
  const store = memoryCaptureStore();
  const p = prepared();
  let lose = true;
  const run = (c: any, onCommand: any) => runSnapCommand(c.key, {
    send: async k => { const a = await api.send(k, c.taskId); return lose ? { status: 0, body: null } : a; },
    read: url => api.read(url), onCommand, ...noWait, attempts: 2,
  });
  await assert.rejects(captureWithResume('u:item', { store, prepare: p.prepare, run }), (e: any) => e.reason === 'unavailable' && e.unknown);
  assert.equal(store.get('u:item')?.key, 'snap:item:k1');
  lose = false;
  api.finish();
  assert.equal((await captureWithResume('u:item', { store, prepare: p.prepare, run })).outcome, 'completed');
  assert.equal(api.commands, 1);
  assert.equal(p.count(), 1);
  assert.deepEqual(new Set(api.sent.map(s => s.key)), new Set(['snap:item:k1']));
});

test('a final answer clears the kept capture; an unknown one or an unexpected error keeps it', async () => {
  const cases: [string, () => Promise<any>, boolean][] = [
    ['refused', async () => { throw new SnapCommandError('x', { reason: 'idempotency-key-reused', status: 409 }); }, false],
    ['failed', async () => { throw new SnapCommandError('x', { reason: 'stage-failed', status: 200, commandId: 'c:1' }); }, false],
    ['timeout', async () => { throw new SnapCommandError('x', { reason: 'timeout', status: 0, unknown: true }); }, true],
    ['unexpected', async () => { throw new Error('boom'); }, true],
  ];
  for (const [name, run, kept] of cases) {
    const store = memoryCaptureStore();
    await assert.rejects(captureWithResume('u:item', { store, prepare: async () => ({ taskId: 't', key: 'snap:i:k' }), run }));
    assert.equal(store.get('u:item') !== null, kept, name);
  }
});

test('regression: a stalled POST is cut at the deadline, aborted, and leaves the key unknown', async () => {
  const signals: AbortSignal[] = [];
  const started = Date.now();
  await assert.rejects(
    runSnapCommand('snap:i:k1', {
      send: (_k, signal) => { signals.push(signal); return new Promise(() => {}); },
      read: async () => assert.fail('no read'),
      deadlineMs: 60, requestTimeoutMs: 1000, backoffMs: () => 0,
    }),
    (e: any) => e instanceof SnapCommandError && e.reason === 'timeout' && e.unknown,
  );
  assert.ok(Date.now() - started < 1000, 'bounded by the deadline, not the request');
  assert.ok(signals.length >= 1 && signals.every(s => s.aborted), 'each stalled call was told to stop');
});

test('regression: one stalled POST is cut at the request timeout and sent again under the same key', async () => {
  const keys: string[] = [];
  const out = await runSnapCommand('snap:i:k1', {
    send: k => { keys.push(k); return keys.length === 1 ? new Promise(() => {}) : Promise.resolve(ok(completed)); },
    read: async () => assert.fail('no read'),
    requestTimeoutMs: 30, backoffMs: () => 0,
  });
  assert.equal(out.outcome, 'completed');
  assert.deepEqual(keys, ['snap:i:k1', 'snap:i:k1']);
});

test('regression: a stalled status read, or its body, is cut at the deadline; the command is kept', async () => {
  // A read whose body never finishes looks like this to runSnapCommand: a call that never settles.
  let reads = 0;
  const started = Date.now();
  await assert.rejects(
    runSnapCommand('snap:i:k1', {
      send: async () => ok(pending),
      read: () => { reads++; return new Promise(() => {}); },
      deadlineMs: 80, requestTimeoutMs: 1000, pollMs: 0,
    }),
    (e: any) => e instanceof SnapCommandError && e.reason === 'pending' && e.commandId === 'c:1' && e.unknown,
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(reads, 1);
});

test('browserCaptureStore keeps a capture across a reload; ignores what is not one', () => {
  const data = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
  try {
    browserCaptureStore().set('u:item', { taskId: 't', key: 'snap:item:k1', commandId: 'c:1', statusUrl: '/command/c%3A1' });
    assert.deepEqual(browserCaptureStore().get('u:item'), { taskId: 't', key: 'snap:item:k1', commandId: 'c:1', statusUrl: '/command/c%3A1' });
    browserCaptureStore().delete('u:item');
    assert.equal(browserCaptureStore().get('u:item'), null);
    data.set('gc:snap-capture:u:bad', '{"taskId":"t","key":"has space"}');
    assert.equal(browserCaptureStore().get('u:bad'), null);
  } finally {
    delete (globalThis as any).localStorage;
  }
});

// Resuming against the stand-in api: a first click that times out pending, then
// later clicks through `send`, which may answer something else first.
const resumeHarness = (store: ReturnType<typeof memoryCaptureStore>, { bind = true } = {}) => {
  const api = fakeApi();
  const p = prepared();
  let t = 0;
  const click = (send?: (k: string, taskId: string) => Promise<any>, read?: (url: string) => Promise<any>) => captureWithResume('u:item', {
    store, prepare: p.prepare,
    run: (c: any, onCommand: any) => runSnapCommand(c.key, {
      send: k => (send ?? api.send)(k, c.taskId), read: url => (read ?? api.read)(url), onCommand,
      sleep: async () => { t += 1000; }, now: () => t, pollMs: 1000, deadlineMs: 3000, backoffMs: () => 0, attempts: 2,
      expectCommandId: bind ? c.commandId ?? null : null,
    }),
  });
  return { api, p, click };
};

test('regression: quota-full storage keeps the capture in memory, and reads it back from there', async () => {
  const data = new Map<string, string>();
  let full = false;
  (globalThis as any).localStorage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { if (full) throw new DOMException('quota', 'QuotaExceededError'); data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  };
  try {
    full = true;
    const store = browserCaptureStore();
    const { api, p, click } = resumeHarness(store);
    await assert.rejects(click(), (e: any) => e.reason === 'pending' && e.unknown);
    assert.equal(data.size, 0, 'nothing reached storage');
    assert.equal(store.get('u:item')?.key, 'snap:item:k1', 'read back from memory, though storage is readable');
    api.finish();
    assert.equal((await click()).outcome, 'completed');
    assert.equal(api.commands, 1, 'one command, not two');
    assert.equal(p.count(), 1, 'one task prepared, not two');
    assert.equal(store.get('u:item'), null);

    // Saved once, then an update the full storage refuses: the newer one, in memory, wins.
    full = false;
    store.set('u:item', { taskId: 't', key: 'snap:item:k9' });
    full = true;
    store.set('u:item', { taskId: 't', key: 'snap:item:k9', commandId: 'c:9', statusUrl: '/command/c%3A9' });
    assert.equal(store.get('u:item')?.commandId, 'c:9');
    store.delete('u:item');
    assert.equal(store.get('u:item'), null, 'delete clears both');
  } finally {
    delete (globalThis as any).localStorage;
  }
});

test('regression: a credential refusal while resuming keeps the binding; renewed credentials resume it', async () => {
  const store = memoryCaptureStore();
  const { api, p, click } = resumeHarness(store);
  await assert.rejects(click(), (e: any) => e.reason === 'pending' && e.unknown);
  const bound = store.get('u:item');
  for (const [status, reason] of [[401, 'no-user'], [403, 'not-granted']] as const) {
    await assert.rejects(click(async () => refused(status, reason)), (e: any) => e.status === status && e.unknown);
    assert.deepEqual(store.get('u:item'), bound, `${status}: the binding to c:1 is kept`);
  }
  api.finish();
  const out = await click();
  assert.equal(out.commandId, 'c:1');
  assert.equal(api.commands, 1);
  assert.equal(p.count(), 1);
});

test('regression: a malformed 200 is unverified, sent again under the same key, and never clears the binding', async () => {
  const malformed = [
    ok({ commandId: 'c:1' }),
    ok({ commandId: 'c:1', outcome: 'completed' }),
    ok({ ...completed, outcome: 'done' }),
    ok({ outcome: 'failed', statusUrl: '/command/c%3A1' }),
    { status: 200, body: { status: 'success', data: 'completed' } },
  ];
  for (const answer of malformed) {
    const store = memoryCaptureStore();
    const { api, p, click } = resumeHarness(store);
    const keys: string[] = [];
    await assert.rejects(
      click(async k => { keys.push(k); return answer; }),
      (e: any) => e instanceof SnapCommandError && e.reason === 'unverified-answer' && e.unknown,
    );
    assert.deepEqual(keys, ['snap:item:k1', 'snap:item:k1'], JSON.stringify(answer));
    assert.equal(store.get('u:item')?.key, 'snap:item:k1');
    api.finish();
    assert.equal((await click()).outcome, 'completed');
    assert.equal(api.commands, 1);
    assert.equal(p.count(), 1);
  }
});

test('regression: a malformed status read, or one about another command, is read again, not taken as final', async () => {
  const reads = [ok({ commandId: 'c:1' }), ok({ ...completed, commandId: 'c:2' }), ok({ ...completed, outcome: 'failed', statusUrl: undefined }), ok(completed)];
  const out = await runSnapCommand('snap:i:k1', { send: async () => ok(pending), read: async () => reads.shift()!, ...noWait });
  assert.deepEqual(out, { commandId: 'c:1', outcome: 'completed', result: 'available' });
  assert.equal(reads.length, 0);
});

const fakeStorage = () => {
  const data = new Map<string, string>();
  const fail = { get: false, set: false, remove: false };
  const storage = {
    getItem: (k: string) => { if (fail.get) throw new Error('read failed'); return data.get(k) ?? null; },
    setItem: (k: string, v: string) => { if (fail.set) throw new DOMException('quota', 'QuotaExceededError'); data.set(k, v); },
    removeItem: (k: string) => { if (fail.remove) throw new Error('remove failed'); data.delete(k); },
  };
  return { data, fail, storage };
};
const withStorage = async (fn: (s: ReturnType<typeof fakeStorage>) => Promise<void>) => {
  const s = fakeStorage();
  (globalThis as any).localStorage = s.storage;
  try { await fn(s); } finally { delete (globalThis as any).localStorage; }
};

test('regression: saved to storage, then storage reads fail: the key stays, from memory', () => withStorage(async st => {
  const store = browserCaptureStore();
  const { api, p, click } = resumeHarness(store);
  await assert.rejects(click(), (e: any) => e.reason === 'pending' && e.unknown);
  assert.equal(st.data.size, 1, 'saved to storage');
  st.fail.get = true;
  assert.equal(store.get('u:item')?.key, 'snap:item:k1');
  api.finish();
  assert.equal((await click()).commandId, 'c:1');
  assert.equal(api.commands, 1);
  assert.equal(p.count(), 1);
}));

test('regression: a deletion storage refuses stays deleted; the completed capture does not come back', () => withStorage(async st => {
  const store = browserCaptureStore();
  const { api, p, click } = resumeHarness(store);
  await assert.rejects(click(), (e: any) => e.reason === 'pending' && e.unknown);
  st.fail.remove = true;
  api.finish();
  assert.equal((await click()).commandId, 'c:1');
  assert.equal(st.data.size, 1, 'storage still holds it');
  assert.equal(store.get('u:item'), null, 'but this page recorded the deletion');
  await click();
  assert.equal(p.count(), 2, 'the next click is a new request');
  assert.deepEqual(api.sent.map(x => x.key), ['snap:item:k1', 'snap:item:k1', 'snap:item:k2']);
}));

test('regression: a resumed POST answered for another command is unverified; the binding to c:1 is kept', async () => {
  for (const bind of [true, false]) { // bound in runSnapCommand, and (unbound there) still in captureWithResume
    const store = memoryCaptureStore();
    const { api, p, click } = resumeHarness(store, { bind });
    await assert.rejects(click(), (e: any) => e.reason === 'pending' && e.unknown);
    const saved = store.get('u:item');
    assert.equal(saved?.commandId, 'c:1');
    const other = { commandId: 'c:2', outcome: 'completed', result: 'available', statusUrl: '/command/c%3A2' };
    for (const data of [other, { ...other, outcome: 'failed', failure: { reason: 'stage-failed' } }]) {
      await assert.rejects(click(async () => ok(data)), (e: any) => e instanceof SnapCommandError && e.unknown, `bind=${bind} ${data.outcome}`);
      assert.deepEqual(store.get('u:item'), saved, `bind=${bind} ${data.outcome}: not updated or cleared`);
    }
    await assert.rejects(click(async () => refused(409, 'idempotency-key-reused')), (e: any) => e.unknown && e.commandId === 'c:1', `bind=${bind} 409`);
    assert.deepEqual(store.get('u:item'), saved, `bind=${bind} 409: a refusal says nothing about c:1`);
    api.finish();
    assert.equal((await click()).commandId, 'c:1');
    assert.equal(store.get('u:item'), null);
    assert.equal(api.commands, 1);
    assert.equal(p.count(), 1);
  }
});

test('regression: an error envelope carrying completed data is unverified, not a completion', async () => {
  const contradictory = [
    { status: 200, body: { status: 'error', error: { reason: 'stage-failed' }, data: completed } },
    { status: 200, body: { status: 'success', error: { reason: 'stage-failed' }, data: completed } },
    { status: 200, body: { error: null, data: completed } },
  ];
  assert.equal(isTransient(contradictory[0]), true);
  for (const answer of contradictory) {
    const store = memoryCaptureStore();
    const { api, click } = resumeHarness(store);
    await assert.rejects(click(async () => answer), (e: any) => e.reason === 'unverified-answer' && e.unknown);
    assert.equal(store.get('u:item')?.key, 'snap:item:k1', JSON.stringify(answer.body));
    // And in a status read: read again, never taken as the result.
    await assert.rejects(click(undefined, async () => answer), (e: any) => e.reason === 'pending' && e.unknown);
    assert.equal(store.get('u:item')?.commandId, 'c:1');
    api.finish();
    assert.equal((await click()).commandId, 'c:1');
  }
});

test('regression: a credential refusal while polling is a kept, unknown error, not a TypeError', async () => {
  for (const [status, reason] of [[401, 'no-user'], [403, 'not-granted']] as const) {
    const store = memoryCaptureStore();
    const { api, click } = resumeHarness(store);
    await assert.rejects(click(undefined, async () => refused(status, reason)),
      (e: any) => e instanceof SnapCommandError && e.status === status && e.reason === reason && e.unknown && e.commandId === 'c:1');
    assert.equal(store.get('u:item')?.commandId, 'c:1');
    api.finish();
    assert.equal((await click()).commandId, 'c:1');
    assert.equal(api.commands, 1);
  }
  // Without a body at all, too.
  await assert.rejects(
    runSnapCommand('snap:i:k1', { send: async () => ok(pending), read: async () => ({ status: 401, body: null }), ...noWait }),
    (e: any) => e instanceof SnapCommandError && e.reason === 'http-401' && e.unknown,
  );
});
