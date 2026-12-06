import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SnapCommandError, captureOnce, isTransient, runSnapCommand, snapCommandKey } from './snap-command';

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
    (e: any) => e instanceof SnapCommandError && e.reason === 'unavailable' && e.status === 0,
  );
  assert.deepEqual(keys, ['snap:i:k1', 'snap:i:k1', 'snap:i:k1']);
});

test('a refusal is final: never retried', async () => {
  for (const [status, reason] of [[403, 'not-granted'], [409, 'idempotency-key-reused'], [400, 'malformed'], [401, 'no-user']] as const) {
    let sends = 0;
    await assert.rejects(
      runSnapCommand('snap:i:k1', { send: async () => { sends++; return refused(status, reason); }, read: async () => assert.fail('no read'), ...noWait }),
      (e: any) => e instanceof SnapCommandError && e.reason === reason && e.status === status,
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
    (e: any) => e instanceof SnapCommandError && e.reason === 'pending' && e.commandId === 'c:1',
  );
});

test('a failed or uncertain command is an error with its reason, not retried', async () => {
  const finishedBadly: any[] = [{ ...completed, outcome: 'failed', failure: { reason: 'stage-failed' } }, { ...completed, outcome: 'uncertain' }];
  for (const data of finishedBadly) {
    let sends = 0;
    await assert.rejects(
      runSnapCommand('snap:i:k1', { send: async () => { sends++; return ok(data); }, read: async () => assert.fail('no read'), ...noWait }),
      (e: any) => e instanceof SnapCommandError && e.commandId === 'c:1' && e.reason === (data.failure?.reason ?? data.outcome),
    );
    assert.equal(sends, 1);
  }
});

test('isTransient: only no answer, a lost body, 429 and 5xx', () => {
  assert.equal(isTransient({ status: 0, body: null }), true);
  assert.equal(isTransient({ status: 200, body: null }), true);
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
