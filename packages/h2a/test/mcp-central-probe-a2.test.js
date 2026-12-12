import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { ConnectionAuthentication } from '../dist/runtime/handover/authentication.js';
import { authenticatedHttpRequest } from '../dist/runtime/handover/authenticated-http.js';
import { readLockQueueSnapshot, resolveMutationFlock, writerDirectory } from '../dist/runtime/handover/mutation.js';
import { startCentralMcpServer } from '../dist/runtime/mcp-central.js';
import { holdWriterLock } from './helpers/writer-lock-churn.mjs';

test('A2: the authenticated probe answers while work admission is full and the mutation lock is held', { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'central-probe-a2-'));
  const root = join(dir, 'store');
  const runtimeBase = join(dir, 'run');
  mkdirSync(runtimeBase, { mode: 0o700 });
  const writer = writerDirectory(root);
  let central, lock, auth;
  const work = [];
  t.after(async () => {
    await lock?.release();
    await Promise.allSettled(work);
    try { await central?.stop(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const challenge = ConnectionAuthentication.prototype.challenge;
  t.mock.method(ConnectionAuthentication.prototype, 'challenge', function (...args) {
    auth = this;
    this.capacity = 2;
    return challenge.apply(this, args);
  });
  central = await startCentralMcpServer({ root, runtimeBase, physicalPrefix: dir, env: {},
    clock: { now: Date.now, setInterval: () => 1, clearInterval() {} } });
  assert.equal(central.kind, 'started');
  const marker = JSON.parse(readFileSync(central.markerPath, 'utf8'));
  const request = (path, options) => authenticatedHttpRequest(central.markerPath, marker, new URL(path, central.endpoint), options);
  const probe = '/_h2a-central/probe';
  assert.equal((await fetch(new URL(probe, central.endpoint), { method: 'POST' })).status, 401);
  await assert.rejects(request(probe, { method: 'GET' }), { status: 401, message: 'probe_control_required' });
  await assert.rejects(request(probe, { method: 'POST', attachmentId: 'work-a' }), { status: 401, message: 'probe_control_required' });

  lock = await holdWriterLock(join(writer, '.mutation.lock'), { tool: resolveMutationFlock() });
  const identities = ['work-a', 'work-b'];
  for (const attachmentId of identities) {
    // These requests occupy the control nonce pool and queue for the writer.
    const pending = request('/_h2a-central/admin/describe', { method: 'POST', body: '{}', attachmentId });
    void pending.catch(() => {});
    work.push(pending);
  }
  const deadline = performance.now() + 3_000;
  while (readLockQueueSnapshot(writer).depth < identities.length && performance.now() < deadline) await delay(10);
  const saturatedQueue = readLockQueueSnapshot(writer);
  assert.equal(saturatedQueue.depth, identities.length, 'both work requests must wait behind the external holder');
  assert.equal(auth.controlNonces.size, auth.capacity);
  for (const attachmentId of identities) {
    auth.challenge({}, attachmentId, 'data');
    auth.frame({}, { attachmentId, transportEpoch: 1, channel: 'responses' });
  }
  // Work sockets are already holding both control challenge slots.
  for (const pool of ['data', 'control']) assert.throws(() => auth.challenge({}, 'overflow', pool), /challenge_capacity/);
  assert.throws(() => auth.frame({}, { attachmentId: 'overflow', transportEpoch: 1, channel: 'responses' }), /sequence_capacity/);

  for (let i = 0; i < 3; i++) {
    const budgetMs = 1_000;
    const started = performance.now();
    const response = await request(probe, { method: 'POST', signal: AbortSignal.timeout(budgetMs) });
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.ok(performance.now() - started < budgetMs, 'probe exceeded its response bound');
    assert.equal(snapshot.generation, marker.generation);
    assert.equal(snapshot.gate, 'OPEN');
    assert.equal(typeof snapshot.loopLagP99Ms, 'number');
    assert.equal(snapshot.attachments, 0);
    assert.ok(snapshot.attachmentLimit > 0);
    assert.equal(snapshot.activeTransaction, null);
    assert.deepEqual(snapshot.authSlots, { used: 2, limit: 2 });
    assert.deepEqual(snapshot.lockQueue, saturatedQueue);
    assert.deepEqual(snapshot.lockQueue, readLockQueueSnapshot(writer));
    assert.equal(lock.child.exitCode, null);
    assert.equal(lock.child.signalCode, null);
    assert.equal(snapshot.requestsCompleted, 0);
    assert.equal(snapshot.sweepSeq, 0);
    assert.equal(snapshot.closingSince, null);
  }
  assert.equal(auth.sequences.size, 2);
  assert.equal(auth.controlNonces.size, 2);
});
