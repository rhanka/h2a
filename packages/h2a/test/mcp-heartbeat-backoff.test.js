import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDiagnosticRateLimit } from '../dist/runtime/mcp/diagnostic-rate.js';
import { HEARTBEAT_LOCK_RETRIES, SessionRegistry } from '../dist/runtime/mcp/sessions.js';

test('heartbeat: a busy mutation lock is retried with backoff inside the period before it is reported', async t => {
  const root = mkdtempSync(join(tmpdir(), 'heartbeat-backoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  t.mock.method(Math, 'random', () => 0.5); // jitter factor 1: delays are period/16, /8, /4
  const errors = [];
  const registry = new SessionRegistry(root, { heartbeatIntervalMs: 1600, onHeartbeatError: error => errors.push(error.message) });
  let busy = Number.POSITIVE_INFINITY, calls = 0;
  registry.touchAsync = async () => {
    calls++;
    if (busy-- > 0) throw Object.assign(new Error('mutation_lock_unavailable'), { code: 'mutation_lock_unavailable' });
  };
  registry.open({ instance: 'claude:fixture:0001' });
  t.after(() => registry.closeAll());
  const advance = async ms => { t.mock.timers.tick(ms); for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setImmediate(resolve)); };

  await advance(1600);
  assert.deepEqual([calls, errors], [1, []], 'the first refusal is not reported');
  await advance(100);
  await advance(200);
  assert.deepEqual([calls, errors], [3, []]);
  await advance(400);
  assert.deepEqual([calls, errors], [1 + HEARTBEAT_LOCK_RETRIES, ['mutation_lock_unavailable']], 'one report for a period that never got the lock');

  // The lock frees up during the next period: no report at all.
  busy = 2;
  await advance(900);
  await advance(100);
  await advance(200);
  await advance(400);
  assert.deepEqual([calls, errors.length], [1 + HEARTBEAT_LOCK_RETRIES + 3, 1]);

  // Any other failure is reported at once, as before.
  registry.touchAsync = async () => { throw new Error('EACCES: fixture'); };
  await advance(900);
  assert.deepEqual(errors, ['mutation_lock_unavailable', 'EACCES: fixture']);
});

test('heartbeat diagnostics: one line per minute and per cause, with the held-back count', () => {
  let now = 1_000_000;
  const limit = createDiagnosticRateLimit(60_000, () => now);
  assert.equal(limit('mutation_lock_unavailable', 'heartbeat failed: busy'), 'heartbeat failed: busy\n');
  for (let index = 0; index < 700; index++) { now += 80; assert.equal(limit('mutation_lock_unavailable', 'heartbeat failed: busy'), undefined); }
  assert.equal(limit('EACCES', 'heartbeat failed: EACCES'), 'heartbeat failed: EACCES\n', 'another cause is not hidden');
  now += 4_000;
  assert.equal(limit('mutation_lock_unavailable', 'heartbeat failed: busy'), 'heartbeat failed: busy (700 more in the last 60 s)\n');
  now += 60_000;
  assert.equal(limit('mutation_lock_unavailable', 'heartbeat failed: busy'), 'heartbeat failed: busy\n');
});
