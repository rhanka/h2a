import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';

import { H2A_SESSION_DEFAULT_EXPIRY_MS, H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS } from '@sentropic/h2a';
import { createLocalStore, listPresence, readPresence } from '../dist/index.js';
import { SessionRegistry } from '../dist/runtime/mcp/sessions.js';
import { establishWriterControl, resolveMutationFlock, writerDirectory } from '../dist/runtime/handover/mutation.js';

/**
 * The 2026-12-06 incident, reproduced as a test: the heartbeat and every
 * attaching bridge want the writer locks for a few milliseconds, so a pure
 * non-blocking attempt almost never finds a free window, retries on every tick
 * and logs every failure. These tests pin the three properties the fix owes:
 * a bounded backoff, coalesced logging, and presence that still never expires
 * while locks churn.
 */

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const TICK_MS = 40;
const EXPIRY_MS = 2_000;

function makeRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), `h2a-hb-backoff-${prefix}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** An established writer control is what routes presence through the writer locks. */
function armWriterControl(root) {
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
  establishWriterControl(root, join(root, 'state'));
}

function writerLockPath(root, name) {
  return join(writerDirectory(root), name);
}

function ensurePrivateLock(path) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
}

/**
 * The production churn: `.presence.lock` changes hands every few milliseconds,
 * and the presence writes that follow each handover are not instantaneous. A
 * holder that only arrives on an interval would let heartbeats look healthy, so
 * the churn runs as a child (the write path is synchronous: an in-process
 * churner would freeze the event loop) and holds the lock for a few ms per turn,
 * non-blocking so a lost race never stalls the loop.
 */
async function churnWriterLock(t, path) {
  ensurePrivateLock(path);
  const script = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const [lockPath, tool] = process.argv.slice(1);
    const fd = fs.openSync(lockPath, 'r+');
    const turn = () => {
      const child = spawn(tool, ['--exclusive', '--nonblock', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
      child.once('exit', status => {
        if (status !== 0) return setImmediate(turn);
        setTimeout(() => { child.kill('SIGTERM'); setImmediate(turn); }, 3);
      });
    };
    turn();
    process.stdin.resume();
  `;
  const churn = spawn(process.execPath, ['-e', script, path, resolveMutationFlock()],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(churn, 'exit');
  const stop = async () => {
    try { churn.stdin.end(); } catch { /* already closed */ }
    await Promise.race([exited, delay(3000).then(() => churn.kill('SIGKILL'))]);
  };
  t.after(stop);
  return { child: churn, stop };
}

test('the backoff window stays inside the presence TTL on the production defaults', t => {
  const root = makeRoot(t, 'invariant');
  const reg = new SessionRegistry(root, { autoHeartbeat: false });
  try {
    // The counter stops growing at 8 × tick; full jitter then waits at most
    // 2 × cap, and recovery lands within two more ticks after the last window.
    assert.equal(reg.heartbeatBackoffCapMs(), H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS * 8);
    assert.equal(reg.heartbeatBackoffMaxWaitMs(), H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS * 16);
    const window = reg.heartbeatBackoffMaxWaitMs() + 2 * H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS;
    assert.ok(window < H2A_SESSION_DEFAULT_EXPIRY_MS,
      `backoff window ${window}ms must stay inside the ${H2A_SESSION_DEFAULT_EXPIRY_MS}ms TTL`);
  } finally {
    reg.closeAll();
  }
});

test('a freerunning heartbeat on a clean store is never throttled', { timeout: 15_000 }, async t => {
  const root = makeRoot(t, 'clean');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:clean:111111111111', sessionId: 'sess:clean' });
  await delay(TICK_MS * 8);
  assert.deepEqual(reports, []);
  const successes = touches.filter(attempt => attempt.ok && attempt.lock === 'presence').length;
  assert.ok(successes >= 3, `an uncontended store must be attempted on every tick, saw ${successes} in 8`);
});

test('a contended heartbeat backs off, logs one line per window, and keeps presence alive', { timeout: 30_000 }, async t => {
  const root = makeRoot(t, 'contended');
  createLocalStore({ root });
  armWriterControl(root);
  const churn = await churnWriterLock(t, writerLockPath(root, '.presence.lock'));
  const reports = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  const opened = reg.open({ instance: 'claude:contended:222222222222', sessionId: 'sess:contended' });

  await delay(TICK_MS * 25);
  const suppressed = reports.reduce((sum, report) => sum + (report.suppressed ?? 1), 0);
  assert.ok(suppressed >= 5, `expected the missing ticks to be coalesced, saw ${suppressed} failed attempts`);
  assert.ok(reports.length <= 6, `expected one line per backoff window, saw ${reports.length}`);
  assert.equal(reports[0].code, 'mutation_lock_unavailable');
  const live = readPresence(root, 'sess:contended');
  assert.ok(live, 'a contended heartbeat must never drop the presence row');
  assert.ok(Date.now() - Date.parse(live.heartbeatAt) < EXPIRY_MS,
    'presence must not expire while the writer lock merely churns');

  await churn.stop();
  const deadline = Date.now() + EXPIRY_MS;
  let recovered = readPresence(root, 'sess:contended');
  while (Date.now() < deadline && Date.parse(recovered.heartbeatAt) === Date.parse(opened.heartbeatAt)) {
    await delay(TICK_MS);
    recovered = readPresence(root, 'sess:contended');
  }
  assert.ok(Date.parse(recovered.heartbeatAt) > Date.parse(opened.heartbeatAt),
    'the heartbeat must land as soon as the lock is free');
});

test('the backoff resets on the first success', { timeout: 30_000 }, async t => {
  const root = makeRoot(t, 'reset');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:reset:333333333333', sessionId: 'sess:reset' });

  for (const round of [1, 2]) {
    const churn = await churnWriterLock(t, writerLockPath(root, '.presence.lock'));
    await delay(TICK_MS * 15);
    const beforeWindows = reports.length;
    const beforeSuccesses = touches.filter(attempt => attempt.ok).length;
    await churn.stop();
    const deadline = Date.now() + EXPIRY_MS;
    while (Date.now() < deadline && touches.filter(attempt => attempt.ok).length === beforeSuccesses) await delay(TICK_MS);
    assert.ok(touches.filter(attempt => attempt.ok).length > beforeSuccesses,
      `round ${round}: the heartbeat must recover once contention stops`);
    await delay(TICK_MS * 3);
    assert.ok(reports.length - beforeWindows <= 1,
      `round ${round}: after a success the counter restarts at the base delay, saw ${reports.length - beforeWindows} windows`);
  }
});

test('five concurrent participants keep presence fresh with bounded log volume', { timeout: 60_000 }, async t => {
  const root = makeRoot(t, 'concurrent');
  createLocalStore({ root });
  armWriterControl(root);
  const churn = await churnWriterLock(t, writerLockPath(root, '.presence.lock'));
  const reports = [];
  const registries = [];
  t.after(() => {
    for (const reg of registries) reg.closeAll();
    return churn.stop();
  });
  const instances = Array.from({ length: 5 }, (_, index) => `claude:concurrent-${index}:44444444444${index}`);
  for (const [index, instance] of instances.entries()) {
    const reg = new SessionRegistry(root, {
      heartbeatIntervalMs: TICK_MS,
      expiryMs: EXPIRY_MS,
      onHeartbeatError: report => reports.push({ index, ...report })
    });
    registries.push(reg);
    reg.open({ instance, sessionId: `sess:concurrent-${index}` });
  }
  const ticks = 20;
  await delay(TICK_MS * ticks);

  const live = listPresence(root, { expiryMs: EXPIRY_MS });
  assert.equal(live.length, instances.length, 'every contended heartbeat must keep its presence row');
  for (const session of live) {
    const age = Date.now() - Date.parse(session.heartbeatAt);
    assert.ok(age < EXPIRY_MS, `${session.sessionId} aged ${age}ms past the ${EXPIRY_MS}ms TTL under contention`);
  }
  // Naively that is one line per tick per participant: 100 lines. The fix owes a
  // line per backoff window instead, and a bounded number of attempts.
  assert.ok(reports.length <= 5 * 5, `expected at most one line per window per participant, saw ${reports.length}`);
});
