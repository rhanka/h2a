import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { ConnectionAuthentication } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authentication';
import { authenticatedHttpRequest, createAuthenticatedServer } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http';
import { readLockQueueSnapshot, resolveMutationFlock, writerDirectory } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation';
import { startCentralMcpServer } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central';
import { marker as fixtureMarker } from './helpers/mh-l0-fixtures.js';
import { holdWriterLock } from './helpers/writer-lock-churn.mjs';

// Each connection owns its socket, so a reservation stays observable while the
// client that took it is still around and disappears only when it leaves.
function connection() {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const get = (endpoint, path, headers = {}) => new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, endpoint), { method: 'GET', agent, headers }, response => {
      let text = ''; response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
    });
    request.on('error', reject); request.end();
  });
  return { get, close: () => agent.destroy() };
}
const probeSlots = auth => [...auth.connections.values()].filter(proof => proof.pool === 'probe').length;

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
    const pending = request('/_h2a-central/admin/describe', { method: 'POST', body: '{}', attachmentId: 'control' });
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
    auth.frame({}, { attachmentId: attachmentId === 'work-a' ? 'control' : attachmentId, transportEpoch: 1, channel: 'responses' });
  }
  // Work sockets are already holding both control challenge slots.
  for (const pool of ['data', 'control']) assert.throws(() => auth.challenge({}, 'overflow', pool), /challenge_capacity/);
  assert.throws(() => auth.frame({}, { attachmentId: 'overflow', transportEpoch: 1, channel: 'responses' }), /sequence_capacity/);

  // Negative isolation under saturation: neither an anonymous client nor
  // ordinary authenticated traffic may take the single reserved probe slot.
  assert.equal(probeSlots(auth), 0, 'ordinary traffic already consumed the reserved probe slot');
  const anonymous = connection();
  try {
    for (let i = 0; i < 3; i++) {
      const attempt = await anonymous.get(central.endpoint, `/_h2a-central/probe-challenge/anonymous-${i}`);
      assert.equal(attempt.status, 401);
      assert.equal(attempt.body.error, 'probe_grant_required');
    }
    assert.equal(probeSlots(auth), 0, 'an unauthenticated challenge reserved the probe slot');
  } finally { anonymous.close(); }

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

test('A2: the reserved probe slot demands an authenticated control grant and refuses replay', { timeout: 20_000 }, async () => {
  const m = fixtureMarker(), key = Buffer.alloc(32, 0x51);
  const auth = new ConnectionAuthentication(m, key, { capacity: 2 });
  const server = createAuthenticatedServer(auth, () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  m.endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
  const holder = connection(), other = connection();
  try {
    const anonymous = await holder.get(m.endpoint, '/_h2a-central/probe-challenge/a1');
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error, 'probe_grant_required');
    assert.equal(probeSlots(auth), 0, 'an unauthenticated client reserved the probe slot');

    // Full ordinary capacity is not a reason to hand over the reserved slot.
    for (const [pool, nonce] of [['control', 'ordinary-1'], ['control', 'ordinary-2'], ['data', 'ordinary-3'], ['data', 'ordinary-4']]) {
      auth.challenge({}, nonce, pool);
    }
    for (const pool of ['control', 'data']) assert.throws(() => auth.challenge({}, `saturated-${pool}`, pool), /challenge_capacity/);
    assert.equal(probeSlots(auth), 0, 'ordinary traffic consumed the reserved probe slot');

    const grant = auth.probeGrant('a2');
    const reserved = await holder.get(m.endpoint, '/_h2a-central/probe-challenge/a2', { 'x-h2a-probe-grant': grant });
    assert.equal(reserved.status, 200);
    assert.equal(probeSlots(auth), 1, 'the authenticated grant must reserve the slot');

    // The grant is bound to the nonce it authorises and cannot be replayed.
    const foreign = await other.get(m.endpoint, '/_h2a-central/probe-challenge/a3', { 'x-h2a-probe-grant': grant });
    assert.equal(foreign.status, 401);
    assert.equal(foreign.body.error, 'probe_grant_required');
    const replayed = await other.get(m.endpoint, '/_h2a-central/probe-challenge/a2', { 'x-h2a-probe-grant': grant });
    assert.equal(replayed.status, 401);
    assert.equal(replayed.body.error, 'probe_grant_replayed');
    assert.equal(probeSlots(auth), 1, 'a refused grant must not take or release the probe slot');

    // The slot survives refused attempts and stays usable by the next real probe.
    holder.close();
    await delay(50);
    assert.equal(probeSlots(auth), 0, 'a closed client must release the reserved probe slot');
    const successor = connection();
    try {
      const fresh = await successor.get(m.endpoint, '/_h2a-central/probe-challenge/a4',
        { 'x-h2a-probe-grant': auth.probeGrant('a4') });
      assert.equal(fresh.status, 200);
      assert.equal(probeSlots(auth), 1);
    } finally { successor.close(); }

    // Replay memory is not the challenge capacity: a capacity lowered to
    // saturate ordinary pools must never starve the probe route by itself.
    const burst = new ConnectionAuthentication(fixtureMarker(), Buffer.alloc(32, 0x52), { capacity: 2 });
    for (let i = 0; i < 5; i++) {
      const socket = {};
      assert.doesNotThrow(() => burst.challenge(socket, `burst-${i}`, 'probe', burst.probeGrant(`burst-${i}`)));
      burst.forget(socket);
    }
  } finally {
    holder.close(); other.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
