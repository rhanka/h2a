import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, json, descriptor } from './helpers/mh-l3-network.js';

// M-a1: Stop-the-line replay scenario for the 16-session relaunch storm.
// Track 01MA8RTBVXPSEGMM0ZA28SJ53Q.
//
// Part 1: registryTools + startup=undefined + central initialize delayed > 1.5s
//   → initialize must answer locally within < 500 ms and never stall for connect().
// Part 2: transient central_unavailable before initialize
//   → process must not exit 2; serves degraded h2a_central_status until central returns.

// M-a3: registry-bridge fast path in bin.ts — verify the routing source level.
test('M-a3: registry-bridge is routed through the bin.ts fast path, not bin-heavy.ts', () => {
  const ROOT = process.cwd();
  const binSrc = readFileSync(join(ROOT, 'packages', 'h2a', 'src', 'bin.ts'), 'utf8');
  // registry-bridge must be excluded from the bin-heavy.ts catch-all branch.
  assert.ok(binSrc.includes('argv[0] !== "registry-bridge"'),
    'bin.ts must exclude registry-bridge from the bin-heavy.ts catch-all');
  // registry-bridge must have its own branch in the MCP fast path.
  assert.ok(binSrc.includes('argv[0] === "registry-bridge"'),
    'bin.ts must branch registry-bridge in the MCP fast path');
  // The fast path must import cmdRegistryBridge directly, not via cli.ts.
  assert.ok(binSrc.includes('./registry/cli-registry.js'),
    'bin.ts fast path must import cli-registry.js directly');
  // The fast path must NOT import bin-heavy.js for registry-bridge.
  const rbBranch = binSrc.slice(binSrc.indexOf('argv[0] === "registry-bridge"'));
  const rbBranchEnd = rbBranch.indexOf('} else {');
  const rbCode = rbBranchEnd > 0 ? rbBranch.slice(0, rbBranchEnd) : rbBranch;
  assert.ok(!rbCode.includes('bin-heavy'),
    'registry-bridge fast path must not import bin-heavy.js');
});

// M-a4: degraded stdio instead of exit 2 on transient central_unavailable.
test('M-a4: cli-registry.ts does not exit 2 on transient central_unavailable (source check)', () => {
  const ROOT = process.cwd();
  const src = readFileSync(join(ROOT, 'packages', 'h2a', 'src', 'registry', 'cli-registry.ts'), 'utf8');
  // The diagnose() catch must NOT return refuse("central_unavailable") — it
  // must set up a degraded startup and continue to delegation.
  const diagnoseCatch = src.slice(src.indexOf('} catch (error) {'), src.indexOf('if (!centralDiagnosis.admitted'));
  assert.ok(!diagnoseCatch.includes('return refuse("central_unavailable"'),
    'diagnose() catch must not refuse central_unavailable (M-a4: degrade instead of exit 2)');
  // The failedPing() catch must NOT return refuse — it must set unavailable = true.
  const pingCatch = src.slice(src.indexOf('catch (error) {', src.indexOf('failedPing')), src.indexOf('if (unavailable)'));
  assert.ok(!pingCatch.includes('return refuse('),
    'failedPing() catch must not refuse (M-a4: treat as unavailable, degrade)');
  // The operator pause refusal must be PRESERVED (security gate).
  assert.ok(src.includes('operator pause active at'),
    'operator pause refusal must be preserved (intentional stop)');
});

// M-a5: storm jitter & non-destructive ensure — verify the source-level change.
test('M-a5: shim-bridge.js runs a load-bounded probe before ensureReplacement (source check)', () => {
  const ROOT = process.cwd();
  const src = readFileSync(join(ROOT, 'packages', 'h2a', 'src', 'runtime', 'handover', 'shim-bridge.js'), 'utf8');
  // M-a5: before ensureReplacement(), a longer-timeout probe (2s) gives a
  // slow-but-alive central time to answer, preventing 16 shims from piling
  // onto launchCentral() during a benign attach storm.
  const ensureSection = src.slice(src.indexOf('M-a5:'), src.indexOf('await ensureReplacement()', src.indexOf('M-a5:')));
  assert.ok(ensureSection.includes('centralMcpPing'), 
    'M-a5: a load-bounded probe must run before ensureReplacement()');
  assert.ok(ensureSection.includes('2000'),
    'M-a5: the probe must use a longer timeout (2s) than the handshake (1.5s)');
});

test('M-a1 part 1: initialize answers locally within 500ms when central handshake is delayed beyond 1.5s', async t => {
  let tick = null;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 1000) { tick = fn; return interval(() => {}, 60_000); }
    return interval(fn, ms, ...args);
  });
  // The central delays its initialize response by 3 seconds (simulating
  // .mutation.lock serialization under a 16-session storm).
  const f = await fixture(async request => {
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (new URL(request.url).pathname.startsWith('/_h2a-central/lease/')) return json({ state: 'identity_disabled' });
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (m.method === 'initialize') {
      // Simulate the storm: central takes 3s to answer initialize.
      await new Promise(r => setTimeout(r, 3000));
      return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'slow-session');
    }
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{}' }] } });
  }, () => ({ registryTools: descriptor.tools, ensure: async () => {} }));
  try {
    const started = Date.now();
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await f.wait(m => m.id === 'init');
    const elapsed = Date.now() - started;
    // RED: On origin/main, initialize blocks behind connect() which waits for
    // the central handshake (1.5s timeout + retry). It must answer in < 500ms.
    assert.equal(init.error, undefined, `initialize must not fail: ${JSON.stringify(init)}`);
    assert.ok(elapsed < 500, `initialize must answer within 500ms, took ${elapsed}ms`);
    assert.equal(init.result.capabilities.tools.listChanged, true);
  } finally { t.mock.restoreAll(); await f.close(); }
});

test('M-a1 part 2: transient central_unavailable before initialize does not exit 2, serves degraded status', async t => {
  let tick = null;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 1000) { tick = fn; return interval(() => {}, 60_000); }
    return interval(fn, ms, ...args);
  });
  let up = false;
  const f = await fixture(async request => {
    if (!up) throw new Error('fixture central is down');
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (new URL(request.url).pathname.startsWith('/_h2a-central/lease/')) return json({ state: 'identity_disabled' });
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'outage-session');
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ state: 'identity_ready', instance: 'fixture' }) }] } });
  }, () => ({ registryTools: descriptor.tools, ensure: async () => {} }), { centralDown: true });
  try {
    // Central is down. initialize must still be answered locally.
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await f.wait(m => m.id === 'init');
    assert.equal(init.error, undefined, `initialize must not fail on central outage: ${JSON.stringify(init)}`);
    // The bridge must still be alive (not exited with code 2).
    assert.equal(f.output.writableEnded, false, 'bridge must not have exited');
    // tools/list during outage returns typed central_unavailable (retry-safe).
    f.send({ id: 'list', method: 'tools/list' });
    const list = await f.wait(m => m.id === 'list');
    assert.equal(list.error?.data?.code, 'central_unavailable', JSON.stringify(list));
    assert.equal(list.error?.data?.retrySafe, true);
    // Central returns. The same stdio process must serve calls without restart.
    up = true;
    await f.heal();
    let reply;
    for (let attempt = 0; attempt < 200; attempt++) {
      if (tick) { tick(); await new Promise(r => setTimeout(r, 20)); }
      const id = `up-${attempt}`;
      f.send({ id, method: 'tools/call', params: { name: 'h2a_identity_status', arguments: {} } });
      reply = await f.wait(m => m.id === id);
      if (reply.result) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(reply?.result, `bridge must serve after central returns: ${JSON.stringify(reply)}`);
  } finally { t.mock.restoreAll(); await f.close(); }
});
