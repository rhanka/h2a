import nodeTest from 'node:test';
const test = (name, fn) => { if (!process.env.MH_L3_CASE || process.env.MH_L3_CASE === name) nodeTest(name, fn); };
import assert from 'node:assert/strict';
import { fixture, json, descriptor } from './helpers/mh-l3-network.js';
import fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnShim } from './helpers/mh-l1-shim.js';

test('real shim should keep local initialization alive while an invalid marker still forbids connection and autostart', async () => {
  const f = await fixture(); let shim;
  try {
    const runtime = join(f.dir, 'run');
    fs.writeFileSync(join(runtime, 'h2a-mcp-central/marker.json'), '{invalid', { mode: 0o600 });
    shim = spawnShim(fileURLToPath(new URL('./helpers/mh-l3-shim.mjs', import.meta.url)),
      [fileURLToPath(new URL('../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/mcp-central-shim.js', import.meta.url)), join(f.dir, 'store'), runtime],
      { ...process.env, H2A_ROOT: join(f.dir, 'store'), XDG_RUNTIME_DIR: runtime, CLAUDE_CODE_SESSION_ID: 'invalid-marker' }, f.dir);
    shim.send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    assert.equal((await shim.response('init')).result.capabilities.tools.listChanged, true);
    assert.equal(shim.child.exitCode, null);
    assert.equal(fs.readFileSync(join(runtime, 'h2a-mcp-central/marker.json'), 'utf8'), '{invalid');
    assert.deepEqual(fs.readdirSync(join(f.dir, 'store')), []);
  } finally { await shim?.close(); await f.close(); }
});

test('shim should initialize locally and retain its catalogue and stdio without any marker or identity', async () => {
  const f = await fixture();
  try {
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { sampling: {} } } });
    const init = await f.wait(m => m.id === 'init');
    assert.equal(init.result.capabilities.tools.listChanged, true);
    assert.equal(init.result.capabilities.sampling, undefined);
    f.send({ id: 'list', method: 'tools/list' });
    assert.ok((await f.wait(m => m.id === 'list')).result.tools.length > 0);
    assert.equal(f.frames.filter(m => m.id === 'init').length, 1);
  } finally { await f.close(); }
});

test('shim should map typed IDs and progress, ignore forged session headers and cancel without waiting for its POST', async () => {
  const admitted = []; let complete; let progress;
  const entered = new Promise(r => { complete = r; });
  const f = await fixture(async request => {
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (request.method === 'GET') return new Response(new ReadableStream({ start(c) { progress = c; }, cancel() {} }), { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json(); admitted.push({ ...m, session: request.headers.get('mcp-session-id') });
    if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'owner-session');
    if (m.method === 'notifications/initialized' || m.method === 'notifications/cancelled') return new Response(null, { status: 202 });
    if (m.params?.hold) {
      complete(m);
      return new Promise(resolve => request.signal.addEventListener('abort', () => resolve(json({ jsonrpc: '2.0', id: m.id, result: {} })), { once: true }));
    }
    return json({ jsonrpc: '2.0', id: m.id, result: { ok: true } }, 'forged-session');
  });
  try {
    f.send({ id: 'i', method: 'initialize', params: { protocolVersion: '2025-06-18' } }); await f.wait(m => m.id === 'i');
    f.send({ id: 1, method: 'ping', params: { hold: true, _meta: { progressToken: 1 } } });
    const first = await entered;
    f.send({ id: '1', method: 'ping' }); await f.wait(m => m.id === '1');
    const second = admitted.find(m => m.method === 'ping' && !m.params?.hold);
    assert.notEqual(first.id, 1); assert.notEqual(second.id, '1'); assert.notEqual(first.id, second.id);
    assert.notEqual(first.params._meta.progressToken, 1);
    while (!progress) await new Promise(r => setTimeout(r, 1));
    progress.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: first.params._meta.progressToken, progress: 1 } }) + '\n\n'));
    assert.equal((await f.wait(m => m.method === 'notifications/progress')).params.progressToken, 1);
    progress.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ jsonrpc: '2.0', id: 'server-request', method: 'sampling/createMessage', params: {} }) + '\n\n'));
    for (let i = 0; !admitted.some(m => m.id === 'server-request') && i < 100; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(admitted.find(m => m.id === 'server-request').error.code, -32601);
    assert.equal(f.frames.some(m => m.id === 'server-request'), false);
    f.send({ method: 'notifications/cancelled', params: { requestId: 1 } });
    for (let i = 0; !admitted.some(m => m.method === 'notifications/cancelled') && i < 100; i++) await new Promise(r => setTimeout(r, 5));
    const cancellation = admitted.find(m => m.method === 'notifications/cancelled');
    assert.equal(cancellation.params.requestId, first.id); assert.equal(cancellation.session, 'owner-session');
    f.send({ id: 'after', method: 'ping' }); await f.wait(m => m.id === 'after');
    assert.equal(admitted.findLast(m => m.method === 'ping').session, 'owner-session');
    assert.equal(f.frames.some(m => m.id === 1), false);
  } finally { await f.close(); }
});

test('resumed notifications should deliver progress for admitted work while cancellation keeps its original transport owner', async () => {
  let stream, call, resumed, cancellation;
  const f = await fixture(async request => {
    const path = new URL(request.url).pathname;
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (path.startsWith('/_h2a-central/lease/')) return json({ state: 'identity_disabled' });
    if (request.method === 'GET') return new Response(new ReadableStream({ start(c) { stream = c; } }), { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (path === '/_h2a-central/resume') {
      resumed = m;
      return json({ attachmentId: m.attachmentId, generation: m.expectedGeneration, transportEpoch: m.expectedTransportEpoch + 1,
        sessionId: 'resumed-session', notifications: [{ jsonrpc: '2.0', method: 'notifications/progress',
          params: { progressToken: call.params._meta.progressToken, progress: 7 } }] });
    }
    if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18' } }, 'original-session');
    if (m.method === 'notifications/cancelled') cancellation = { ...m, session: request.headers.get('mcp-session-id'), epoch: request.headers.get('x-h2a-auth-transport-epoch') };
    if (m.params?.hold) {
      call = m;
      return new Promise(resolve => request.signal.addEventListener('abort', () => resolve(json({ jsonrpc: '2.0', id: m.id, result: {} })), { once: true }));
    }
    return new Response(null, { status: 202 });
  });
  try {
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18' } }); await f.wait(m => m.id === 'init');
    f.send({ id: 1, method: 'ping', params: { hold: true, _meta: { progressToken: 'original-progress' } } });
    for (let i = 0; (!call || !stream) && i < 200; i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(call); assert.ok(stream); stream.error(new Error('fixture disconnect'));
    for (let i = 0; !f.frames.some(m => m.method === 'notifications/progress') && i < 250; i++) await new Promise(r => setTimeout(r, 20));
    assert.ok(resumed, 'the same generation must resume its transport');
    assert.equal(f.frames.find(m => m.method === 'notifications/progress')?.params.progressToken, 'original-progress');
    f.send({ method: 'notifications/cancelled', params: { requestId: 1 } });
    for (let i = 0; !cancellation && i < 100; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(cancellation?.params.requestId, call.id);
    assert.equal(cancellation.session, 'original-session'); assert.equal(cancellation.epoch, '1');
    assert.equal(f.frames.some(m => m.id === 1), false);
  } finally { await f.close(); }
});

test('lost tools/list and identity replies should never be automatically replayed', async () => {
  let calls = 0;
  const f = await fixture(async request => {
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    const m = await request.json();
    if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'session');
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    calls++; return new Response('{{response lost', { headers: { 'content-type': 'application/json' } });
  });
  try {
    f.send({ id: 'i', method: 'initialize', params: {} }); await f.wait(m => m.id === 'i');
    f.send({ id: 'call', method: 'tools/call', params: { name: 'h2a_identity_status', arguments: {} } });
    const reply = await f.wait(m => m.id === 'call');
    assert.equal(reply.error.data.code, 'outcome_unknown'); assert.equal(calls, 1);
    f.send({ id: 'list', method: 'tools/list' });
    assert.ok((await f.wait(m => m.id === 'list')).result.tools.length > 0);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test('shim should retain its live notification transport after a lease timeout during a frozen transfer', async t => {
  let leaseBudget, observed, notifications, timer;
  const observation = new Promise(resolve => { observed = resolve; });
  const timeout = AbortSignal.timeout;
  let armed = false, leases = 0, resumes = 0;
  let streamOpened;
  const streamReady = new Promise(resolve => { streamOpened = resolve; });
  const interval = globalThis.setInterval;
  // fixture starts supervision before initialization completes. Gate every
  // tick until the live stream and its fault injection are both ready.
  const timerMock = t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) =>
    ms === 1000 ? interval(() => { if (armed) fn(...args); }, ms) : interval(fn, ms, ...args));
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (armed && ms === 2000) {
      leaseBudget = new AbortController();
      return leaseBudget.signal;
    }
    return timeout(ms);
  });
  const f = await fixture(async request => {
    const path = new URL(request.url).pathname;
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (path.startsWith('/_h2a-central/lease/')) {
      if (++leases === 1) leaseBudget.abort(new DOMException('fixture lease timeout', 'TimeoutError'));
      else observed('lease');
      return json({ state: 'identity_disabled' });
    }
    if (path === '/_h2a-central/resume') {
      resumes++; observed('resume');
      // The real central closes admissions at the transfer barrier.
      return new Response(JSON.stringify({ error: 'admission_closed' }), { status: 409 });
    }
    if (request.method === 'GET') return new Response(new ReadableStream({ start(controller) { notifications = controller; streamOpened(); } }),
      { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18' } }, 'original-session');
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: m.id, result: {} });
  });
  timerMock.mock.restore();
  try {
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18' } }); await f.wait(m => m.id === 'init');
    f.send({ id: 'ready', method: 'ping' }); await f.wait(m => m.id === 'ready');
    let streamGuard;
    try {
      await Promise.race([streamReady, new Promise((_, reject) => {
        streamGuard = setTimeout(() => reject(new Error('fixture SSE stream never opened')), 5000);
      })]);
    } finally { clearTimeout(streamGuard); }
    armed = true;
    timer = setTimeout(() => observed('timeout'), 5000);
    assert.equal(await observation, 'lease', 'a failed control request must not resume a still-live frozen transport');
    assert.equal(resumes, 0);
    notifications.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message',
      params: { data: 'retained G0 stream' } }) + '\n\n'));
    assert.equal((await f.wait(m => m.method === 'notifications/message')).params.data, 'retained G0 stream');
    f.send({ id: 'after', method: 'ping' }); assert.ok((await f.wait(m => m.id === 'after')).result);
  } finally { clearTimeout(timer); await f.close(); }
});

test('control should cancel local requests at the 32-call limit without any application dispatch', async () => {
  let release, entered;
  const ready = new Promise(r => { entered = r; }); let applicationCalls = 0;
  const f = await fixture(async request => {
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    const m = await request.json();
    if (m.method === 'initialize') { entered(); return new Promise(r => { release = () => r(json({ jsonrpc: '2.0', id: m.id, result: {
      protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'session')); }); }
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    applicationCalls++; return json({ jsonrpc: '2.0', id: m.id, result: {} });
  });
  try {
    f.send({ id: 'i', method: 'initialize', params: {} }); await ready;
    for (let id = 0; id < 32; id++) f.send({ id, method: 'ping' });
    f.send({ id: 'overflow', method: 'ping' });
    assert.equal((await f.wait(m => m.id === 'overflow')).error.data.code, 'request_capacity');
    for (let id = 0; id < 32; id++) f.send({ method: 'notifications/cancelled', params: { requestId: id } });
    release();
    f.send({ id: 'after', method: 'ping' }); await f.wait(m => m.id === 'after');
    assert.equal(applicationCalls, 1);
    assert.equal(f.frames.some(m => typeof m.id === 'number'), false);
  } finally { release?.(); await f.close(); }
});

test('unframed oversized input should be bounded while later valid input still works', async () => {
  const f = await fixture();
  try {
    f.input.write('x'.repeat(4 * 1024 * 1024 + 1));
    assert.equal((await f.wait(m => m.error?.data?.code === 'input_budget')).error.data.code, 'input_budget');
    f.input.write('\n'); f.send({ id: 'i', method: 'initialize', params: {} }); await f.wait(m => m.id === 'i');
    f.send({ id: 'list', method: 'tools/list' }); assert.ok((await f.wait(m => m.id === 'list')).result.tools.length);
  } finally { await f.close(); }
});

// B2 — a registry-admitted bridge must survive a central outage. Claude Code
// caches a failed MCP handshake ("Skipping connection (recent failure cached
// … 15 min)"), so an initialize that fails while the central is down pins the
// session to a dead server for the rest of the cache window. The handshake is
// therefore LOCAL: it must complete and stay up, tool calls must answer a
// typed central_unavailable meanwhile, and the bridge must reconnect on its
// own (bounded backoff) so the SAME process serves calls once the central is
// back — no client restart, no manual reconnect.
test('registry-admitted bridge should complete its handshake with the central down and serve calls after it returns', async t => {
  let up = false, tick = null, served = 0;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 1000) { tick = fn; return interval(() => {}, 60_000); }
    return interval(fn, ms, ...args);
  });
  const f = await fixture(async request => {
    if (!up) throw new Error('fixture central is down');
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (new URL(request.url).pathname.startsWith('/_h2a-central/lease/')) return json({ state: 'identity_disabled' });
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'outage-session');
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    served++;
    return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ state: 'identity_ready', instance: 'fixture' }) }] } });
  }, () => ({ registryTools: descriptor.tools, ensure: async () => {} }), { centralDown: true });
  try {
    const started = Date.now();
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await f.wait(m => m.id === 'init');
    // The handshake is answered locally while the central cannot be reached.
    assert.equal(init.error, undefined, `initialize must not fail on a central outage: ${JSON.stringify(init)}`);
    assert.equal(init.result.capabilities.tools.listChanged, true);
    assert.ok(Date.now() - started < 5000, 'the handshake must not wait on the central');
    // No generation has been proven, so the catalogue is NOT served yet: the
    // client gets the typed outage error instead of memory tools a refused
    // binding would have to take back, and nothing was dispatched.
    f.send({ id: 'list', method: 'tools/list' });
    const list = await f.wait(m => m.id === 'list');
    assert.equal(list.result, undefined, JSON.stringify(list));
    assert.equal(list.error.data.code, 'central_unavailable');
    assert.equal(list.error.data.retrySafe, true);
    // An admitted tool call made blindly (during the outage) answers the typed
    // outage error, and it is RETRY-SAFE: the request never left the bridge
    // (`dispatchState !== 'possible'`), so a client may replay it verbatim once
    // admission lands. `initialize_required` would mean the handshake itself
    // failed, which the assertions above rule out.
    f.send({ id: 'blind', method: 'tools/call', params: { name: 'h2a_identity_status', arguments: {} } });
    const blind = await f.wait(m => m.id === 'blind');
    assert.equal(blind.result, undefined, 'a tool call cannot dispatch without admission');
    assert.equal(blind.error.data.code, 'central_unavailable', JSON.stringify(blind.error));
    assert.equal(blind.error.data.retrySafe, true, 'a call that never dispatched is retry-safe');
    // The central returns on its published address. The bridge reconnects by
    // itself: no restart, no second initialize — the same stdio process serves
    // the call, and the client is told once that the catalogue grew.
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
    assert.ok(reply?.result, `the same bridge must serve the call after the central returns: ${JSON.stringify(reply)}`);
    assert.ok(served >= 1);
    // The catalog grew once: admission is announced once, not on every retry.
    assert.equal(f.frames.filter(m => m.method === 'notifications/tools/list_changed').length, 1,
      'admission is announced to the client exactly once');
    assert.equal(f.frames.filter(m => m.id === 'init').length, 1, 'the client handshake happens exactly once');
    assert.equal(f.output.writableEnded, false);
  } finally { t.mock.restoreAll(); await f.close(); }
});

test('registry-admitted bridge must not admit the catalogue until upstream proves its contract', async t => {
  let failCatalogue = true, tick = null;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 1000) { tick = fn; return interval(() => {}, 60_000); }
    return interval(fn, ms, ...args);
  });
  const f = await fixture(async request => {
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (new URL(request.url).pathname.startsWith('/_h2a-central/lease/')) return json({ state: 'identity_disabled' });
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'cat-gate-session');
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{}' }] } });
  }, () => ({
    registryTools: descriptor.tools,
    fetchCatalogue: async (_owner, perform) => failCatalogue
      ? { ok: false, status: 503, json: async () => ({ error: 'catalogue_unavailable' }) }
      : perform(),
  }));
  try {
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await f.wait(m => m.id === 'init');
    assert.equal(init.error, undefined);
    // The generation connected but failed to prove its catalogue: admission
    // must stay pending (no tools/list_changed, tools/list still gated).
    assert.equal(f.frames.filter(m => m.method === 'notifications/tools/list_changed').length, 0,
      'unproven catalogue must not emit tools/list_changed');
    f.send({ id: 'list', method: 'tools/list' });
    const list = await f.wait(m => m.id === 'list');
    assert.equal(list.result, undefined, 'unproven catalogue must not be served');
    assert.equal(list.error.data.code, 'central_unavailable');
    assert.equal(list.error.data.retrySafe, true);
    // Once upstream proves the matching catalogue, supervision admits it once
    // and notifies tools/list_changed.
    failCatalogue = false;
    assert.ok(tick, 'supervision loop must be scheduled');
    tick();
    await f.wait(m => m.method === 'notifications/tools/list_changed');
    f.send({ id: 'list-after', method: 'tools/list' });
    const after = await f.wait(m => m.id === 'list-after');
    assert.ok(after.result?.tools?.length > 0, 'admitted catalogue must be served after proof');
    assert.equal(f.frames.filter(m => m.method === 'notifications/tools/list_changed').length, 1);
  } finally { t.mock.restoreAll(); await f.close(); }
});
