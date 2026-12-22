import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fixture, json, descriptor } from './helpers/mh-l3-network.js';
import { fixture as memoryFixture, entry as memoryEntry, configuration as memoryConfiguration } from './helpers/engram-memory-contract.js';
import { registryPackageManifest } from '@sentropic/cluster-mesh/workstation/local/h2a/registry/manifest';
import { trackRegistryPackageManifest } from '@sentropic/track/registry/manifest';
import { canonicalJson, sha256Hex, validateRegistryEntry } from '@sentropic/cluster-mesh/workstation/local/h2a/registry/descriptors';

// M-a1: Stop-the-line replay scenario for the 16-session relaunch storm.
// Track 01MA8RTBVXPSEGMM0ZA28SJ53Q. Cross-family review follow-up (PR #1217):
// every check below is BEHAVIORAL — it executes the real code path and asserts
// on observable outcomes (exit codes, JSON-RPC frames, delegated arguments).
// No readFileSync source-grep substitutes.
//
// Part 1: registryTools + startup=undefined + central initialize delayed > 1.5s
//   → initialize must answer locally within the local-answer budget and never
//     stall for connect().
// Part 2: transient central_unavailable before initialize
//   → the shim process must not exit 2; it serves retry-safe typed errors until
//     the central returns, then self-heals on the same stdio process.

function scratch(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-storm-'));
  chmodSync(dir, 0o700);
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function captureStreams() {
  let stdout = '', stderr = '';
  return {
    stdout: { write(text) { stdout += text; } },
    stderr: { write(text) { stderr += text; } },
    cwd: () => process.cwd(),
    text: () => ({ stdout, stderr })
  };
}

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

// The mh-l3-network fixture's wait() polls for 1s only; the slow-central
// scenarios need a longer budget (the shim's connect() cascade is
// timeout-bounded but can take several seconds under the simulated storm).
async function waitFrame(f, predicate, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    const found = f.frames.find(predicate);
    if (found) return found;
    if (Date.now() - started > timeoutMs) {
      assert.fail('expected frame within ' + timeoutMs + 'ms: ' + JSON.stringify(f.frames));
    }
    await new Promise(r => setTimeout(r, 5));
  }
}

// Shared-central registry-bridge fixture: an isolated HOME/RUNTIME with a
// provisioned bridge lock whose h2a entry runs in shared-central mode.
async function centralBridgeFixture(dir, { memory = false } = {}) {
  const { provisionBridgeLock } = await import('@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock');
  const home = join(dir, 'home'), runtimeBase = join(dir, 'runtime'), root = join(dir, 'root');
  const configDir = join(home, '.config', 'sentropic', 'h2a');
  for (const d of [home, runtimeBase, root, configDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const configPath = join(configDir, 'config.json');
  const lockPath = join(dir, 'bridge.lock.json');
  provisionBridgeLock({ lockPath, host: 'claude', profile: 'default',
    ...(memory ? { memory: { entry: memoryEntry, config: memoryConfiguration } } : {}) });
  const args = ['serve', '--host', 'claude', '--lock', lockPath, '--runtime-base', runtimeBase];
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_RUNTIME_DIR: runtimeBase,
    H2A_ROOT: root, H2A_MCP_CENTRAL: '1', REMOTE_CLI_CONFIG_HOME: home,
    CLAUDE_CODE_SESSION_ID: 'storm-fixture', TMPDIR: dir };
  return { dir, home, runtimeBase, root, configPath, lockPath, args, env };
}

// --- BLOCKING 1 (M-a4): an unreadable or invalid central policy keeps the
// typed initialize refusal with exit 2. M-a4 may degrade ONLY the specific
// slow-path/timeout case; a policy that cannot be read or validated is a
// fail-closed refusal, exactly as on the base commit.
test('M-a4 BLOCKING: non-boolean h2a.central.autoStart refuses with exit 2 and a typed message', async () => {
  const { cmdRegistryBridge } = await import('@sentropic/cluster-mesh/workstation/local/h2a/registry/cli-registry');
  await scratch(async dir => {
    const f = await centralBridgeFixture(dir);
    await withEnv(f.env, async () => {
      for (const value of ['false', null, 0, [], {}]) {
        writeFileSync(f.configPath, JSON.stringify({ h2a: { central: { autoStart: value } } }));
        const io = captureStreams();
        const calls = [];
        const code = await cmdRegistryBridge(f.args, io, {
          ensureCentral: async () => calls.push('launch'),
          delegateServe: async () => { calls.push('delegate'); return 0; }
        });
        assert.equal(code, 2, `autoStart=${JSON.stringify(value)} must exit 2, got ${code}`);
        const { stdout, stderr } = io.text();
        const frame = JSON.parse(stdout);
        assert.equal(frame.id, null);
        assert.match(frame.error.message, /^central_unavailable: /);
        assert.ok(frame.error.message.includes(f.configPath),
          'refusal must name the unreadable config path');
        assert.match(frame.error.message, /h2a\.central\.autoStart.*boolean/);
        assert.equal(stderr, `h2a registry-bridge serve: ${frame.error.message}\n`);
        assert.deepEqual(calls, [], 'a refused policy must never reach ensure or delegate');
      }
    });
  });
});

test('M-a4 BLOCKING: unparseable config.json refuses with exit 2 (fail-closed)', async () => {
  const { cmdRegistryBridge } = await import('@sentropic/cluster-mesh/workstation/local/h2a/registry/cli-registry');
  await scratch(async dir => {
    const f = await centralBridgeFixture(dir);
    await withEnv(f.env, async () => {
      writeFileSync(f.configPath, 'not json at all {');
      const io = captureStreams();
      const calls = [];
      const code = await cmdRegistryBridge(f.args, io, {
        ensureCentral: async () => calls.push('launch'),
        delegateServe: async () => { calls.push('delegate'); return 0; }
      });
      assert.equal(code, 2, `unparseable config must exit 2, got ${code}`);
      const frame = JSON.parse(io.text().stdout);
      assert.match(frame.error.message, /^central_unavailable: /);
      assert.deepEqual(calls, []);
    });
  });
});

// --- BLOCKING 1 (M-a4, #1098): covered by the two tests above plus the
// existing contract test "invalid policy returns one typed initialize refusal
// even with a live owner" in mcp-central-bridge-resilience.test.js, which
// pins exit 2 for a non-boolean autoStart with BOTH a live and a missing
// central. A policy that cannot be read or validated must never reach the
// delegation path with attachOnly=false (which would disable the shim's own
// centralAttachOnly() fallback and equip ensure() despite autoStart:false).

// --- BLOCKING 2 (M-a2): an UNCONFIGURED central still refuses the memory
// initialize. The local fast answer applies only where the old path would
// have answered successfully; a central that ANSWERED and refused admission
// must fail the initialize with the typed refusal, as registry-memory-round3
// documents.
async function memoryShimSession(root, { lock, f, configured }) {
  const central = await import('@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central');
  const { bridgeCentralMcpStdio } = await import('@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client');
  const { captureCentralAttachment } = await import('@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context');
  const { bridgeLockDigest } = await import('@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock');
  const { composeDaemonRegistry } = await import('@sentropic/cluster-mesh/workstation/local/h2a/registry/sentropic-daemon');
  const runtimeBase = join(root, 'runtime'), physicalPrefix = join(root, 'prefix');
  mkdirSync(runtimeBase, { mode: 0o700 }); mkdirSync(physicalPrefix, { mode: 0o700 });
  const server = await central.startCentralMcpServer({ root, runtimeBase, physicalPrefix, env: {},
    ...(configured ? { registry: { lock, memory: f.memory } } : {}) });
  const input = new PassThrough(), output = new PassThrough(), controller = new AbortController();
  const frames = [];
  let buffer = '';
  output.on('data', data => {
    buffer += data.toString();
    for (;;) {
      const newline = buffer.indexOf('\n'); if (newline < 0) break;
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
      frames.push(JSON.parse(line));
    }
  });
  const tools = (await composeDaemonRegistry({ view: 'combined', root, lock, memory: f.memory })).tools();
  const attachment = captureCentralAttachment(root, root,
    { host: 'codex', 'registry-lock-digest': configured ? bridgeLockDigest(lock) : 'f'.repeat(64) }, {
      H2A_NATIVE_PRESENCE_NAME: 'codex-storm',
      H2A_NATIVE_PRESENCE_BINDING: 'codex:11111111-1111-4111-8111-111111111111',
      H2A_NATIVE_PTY_SESSION: 'h2a-codex-storm'
    });
  const serving = bridgeCentralMcpStdio({ runtimeBase, stdin: input, stdout: output,
    signal: controller.signal, workspaceRoot: root, attachment, registryTools: tools });
  const request = (id, method, params) => new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const frame = frames.find(frame => frame.id === id);
      if (frame) { clearInterval(timer); resolve(frame); }
      else if (Date.now() - started > 10000) { clearInterval(timer); reject(new Error('no answer to ' + method)); }
    }, 5);
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { f, serving, controller, input, output, server, request, frames,
    async done() { controller.abort(); input.end(); await serving.catch(() => {}); output.destroy(); await server.stop(); } };
}

// Same lock shape as registry-memory-round3.test.js lockFor(): every selected
// entry carries its pinned digest and config digest, or the central refuses
// the lock with invalid_entry before any initialize is answered.
function memoryLock() {
  const h2aEntry = registryPackageManifest.entries.find(e => e.id === 'sentropic.h2a');
  const trackEntry = trackRegistryPackageManifest.entries.find(e => e.id === 'sentropic.track');
  const entries = [h2aEntry, trackEntry, memoryEntry];
  const configs = [{ mode: 'shared-central', serviceBindingRef: 'h2a-local-central' },
    { access: 'read-only', repositoryBindingRef: 'h2a-attachment-workspace' }, { ...memoryConfiguration }];
  return { format: 'h2a.registry-bridge-lock/v1', lockVersion: 1, revision: 1, host: 'claude', profile: 'default',
    bridge: { command: 'h2a', args: [] },
    selection: entries.map(e => ({ kind: 'mcp', id: e.id, entryVersion: e.entryVersion })),
    entries: Object.fromEntries(entries.map((e, i) => [e.id,
      { digest: validateRegistryEntry(e).digest, config: configs[i], configDigest: sha256Hex(canonicalJson(configs[i])) }])),
    compatibility: { hostFeatures: ['stdio', 'streamable-http', ...memoryEntry.compatibility.requiredHostFeatures],
      protocolVersions: ['2025-06-18'] } };
}

test('M-a2 BLOCKING: unconfigured central refuses the memory initialize (round3 contract)', async () => {
  await scratch(async root => {
    const f = memoryFixture();
    const session = await memoryShimSession(root, { lock: memoryLock(), f, configured: false });
    try {
      const init = await session.request(1, 'initialize',
        { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'storm-unconfigured', version: '1' } });
      assert.ok(init.error, 'unconfigured central must refuse the memory initialize');
      assert.equal(init.id, 1);
      const list = await session.request(2, 'tools/list', {});
      assert.ok(list.error, 'no memory descriptors before central admission');
      assert.equal(session.f.calls.length, 0, 'no engine call without central admission');
    } finally { await session.done(); }
  });
});

test('M-a2 BLOCKING: configured+admitted central answers initialize and then serves memory tools', async () => {
  await scratch(async root => {
    const f = memoryFixture();
    const session = await memoryShimSession(root, { lock: memoryLock(), f, configured: true });
    try {
      const init = await session.request(1, 'initialize',
        { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'storm-admitted', version: '1' } });
      assert.ok(init.result, `selected central admits initialize: ${JSON.stringify(init)}`);
      // tools/list immediately after initialize must see the admitted catalogue
      // (the old path answered initialize only after connect() settled).
      const list = await session.request(2, 'tools/list', {});
      assert.ok(list.result, `tools/list must succeed after admission: ${JSON.stringify(list)}`);
      assert.equal(list.result.tools.filter(t => t.name.startsWith('engram_memory_')).length, 6);
    } finally { await session.done(); }
  });
});

// --- MAJOR 1 (M-a2): a TRANSIENT reachedCentral error (e.g.
// attachment_exists_resume_required, mutation_lock_unavailable) must NOT
// permanently latch admission='refused'. Only a genuine admission/binding
// refusal (missing_binding, integrity_mismatch) latches it.
test('M-a2 MAJOR: transient reachedCentral error does not latch admission refused', async t => {
  let tick = null;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 1000) { tick = fn; return interval(() => {}, 60_000); }
    return interval(fn, ms, ...args);
  });
  // The central answers initialize with a TRANSIENT refusal (attachment
  // already exists — resume required), then admits on the retry.
  let initializes = 0;
  const f = await fixture(async request => {
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (new URL(request.url).pathname.startsWith('/_h2a-central/lease/')) return json({ state: 'identity_disabled' });
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (m.method === 'initialize') {
      initializes++;
      if (initializes === 1) {
        return new Response(JSON.stringify({ error: 'attachment_exists_resume_required' }),
          { status: 409, headers: { 'content-type': 'application/json' } });
      }
      return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'storm-session');
    }
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{}' }] } });
  }, () => ({ registryTools: descriptor.tools, ensure: async () => {} }));
  try {
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await f.wait(m => m.id === 'init');
    assert.equal(init.error, undefined, `initialize must not fail on a transient refusal: ${JSON.stringify(init)}`);
    // Drive recovery ticks until the central admits; the catalogue must open.
    let list;
    for (let attempt = 0; attempt < 300; attempt++) {
      if (tick) { tick(); await new Promise(r => setTimeout(r, 10)); }
      f.send({ id: `list-${attempt}`, method: 'tools/list' });
      list = await f.wait(m => m.id === `list-${attempt}`);
      if (list.result) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(list?.result,
      'a transient reachedCentral error must not permanently latch admission=refused; ' +
      `last tools/list: ${JSON.stringify(list)}`);
  } finally { t.mock.restoreAll(); await f.close(); }
});

// --- M-a3 BLOCKING: the bin.ts registry-bridge fast path must stay thin at
// RUNTIME. Behavioral pin (replaces the deleted source-grep test): spawn the
// real dist/bin.js with `registry-bridge serve` under a module-load tracking
// loader and assert the heavy modules (cli.js monolith, bin-heavy.js,
// focus/serve.js, phase-trace.js) are never loaded. The bridge refuses fast
// (exit 2, missing_lock) on a nonexistent lock — the refusal happens after
// the fast-path imports, so the load set is exactly what the fast path pays.
test('M-a3 BLOCKING: bin.js registry-bridge serve never loads cli.js/bin-heavy.js (runtime import isolation)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  await scratch(async dir => {
    // ESM loader hook: record every resolved module URL, one per line.
    // Node 22 requires module.register() — a bare --import of the hook file
    // does not install it as a loader.
    const logPath = join(dir, 'loaded-modules.txt');
    const hookPath = join(dir, 'load-tracker.mjs');
    const registerPath = join(dir, 'register-tracker.mjs');
    writeFileSync(hookPath, `
import { appendFileSync } from 'node:fs';
export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  try { appendFileSync(${JSON.stringify(logPath)}, result.url + '\\n'); } catch {}
  return result;
}
`);
    writeFileSync(registerPath, `
import { register } from 'node:module';
register(${JSON.stringify(hookPath)}, import.meta.url);
`);
    const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const run = spawnSync(process.execPath, [
      '--import', registerPath, bin, 'registry-bridge', 'serve',
      '--host', 'claude', '--lock', join(dir, 'nonexistent.lock.json'),
      '--runtime-base', join(dir, 'runtime')
    ], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
        XDG_RUNTIME_DIR: join(dir, 'runtime'), H2A_ROOT: join(dir, 'root'),
        REMOTE_CLI_CONFIG_HOME: home, CLAUDE_CODE_SESSION_ID: 'storm-m-a3',
        H2A_MCP_CENTRAL: '1', H2A_BRIDGE_DIRECT_STDIO: undefined, TMPDIR: dir },
      encoding: 'utf8', timeout: 60_000
    });
    // The fast path must reach the bridge and refuse on the missing lock
    // (exit 2, typed missing_lock frame) — not crash on an import error.
    assert.equal(run.status, 2, `expected the typed missing_lock refusal, got status ${run.status}: ${run.stderr}`);
    const frame = JSON.parse(run.stdout.trim().split('\n')[0]);
    assert.match(frame.error.message, /^missing_lock: /, `unexpected refusal: ${run.stdout}`);
    const { readFileSync } = await import('node:fs');
    const loaded = readFileSync(logPath, 'utf8').trim().split('\n');
    const heavy = loaded.filter(url =>
      /\/dist\/cli\.js$/.test(url) || /\/dist\/bin-heavy\.js$/.test(url) ||
      /\/dist\/runtime\/focus\/serve\.js$/.test(url) || /phase-trace/.test(url));
    assert.deepEqual(heavy, [],
      `the registry-bridge fast path must not load the heavy modules, loaded: ${heavy.join(', ')}`);
    // Sanity: the fast path DID load its own modules (the tracker works and
    // the bridge really ran) — cli-registry.js must be present.
    assert.ok(loaded.some(url => /\/dist\/registry\/cli-registry\.js$/.test(url)),
      'the fast path must load cli-registry.js (tracker sanity)');
  });
});

// --- M-a3 + #1213 BLOCKING 1 (bin.ts directStdio forwarding, behavioral):
// under the explicit H2A_BRIDGE_DIRECT_STDIO=1 opt-in the fast path must
// forward registry?.directStdio exactly like cli.ts:8789 — the delegate runs
// runMcpServe, serving the FULL proven registry tool surface in-process. A
// fast path that ignores directStdio silently routes the opt-in through
// runCentralShim, whose bridge (admission pending, no central) WITHHOLDS the
// registry-only tools (list_components, get_schema, render, submit_intent,
// render_*): 98 tools instead of 105. That silent bypass is the #1213
// regression this test pins RED (old bin.ts) / GREEN (forwarding bin.ts).
test('M-a3/#1213 BLOCKING: bin.js registry-bridge serve under H2A_BRIDGE_DIRECT_STDIO=1 serves the full registry surface via runMcpServe (not the central shim)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  await scratch(async dir => {
    // Valid lock + central disabled: without the opt-in the bridge refuses
    // (F-03); with the opt-in it must serve stdio in-process via runMcpServe.
    const { provisionBridgeLock } = await import('@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock');
    const home = join(dir, 'home');
    const root = join(home, 'h2a-workspace', '.h2a');
    const runtime = join(dir, 'runtime');
    for (const d of [home, root, runtime]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const lock = join(dir, 'fixture.lock.json');
    provisionBridgeLock(lock);
    const configDir = join(home, '.config', 'sentropic', 'h2a');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ h2a: { central: { enabled: false } } }));
    const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
    const run = spawnSync(process.execPath, [
      bin, 'registry-bridge', 'serve',
      '--host', 'claude', '--lock', lock, '--runtime-base', runtime
    ], {
      env: { ...process.env, HOME: home, H2A_ROOT: root, XDG_CONFIG_HOME: join(home, '.config'),
        XDG_RUNTIME_DIR: runtime, REMOTE_CLI_CONFIG_HOME: home,
        CLAUDE_CODE_SESSION_ID: 'storm-m-a3-direct',
        H2A_MCP_CENTRAL: '0', H2A_BRIDGE_DIRECT_STDIO: '1', TMPDIR: dir },
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '0' } } }) + '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n',
      encoding: 'utf8', timeout: 60_000
    });
    assert.equal(run.status, 0, `direct opt-in serve must succeed, got ${run.status}: ${run.stderr}`);
    const frames = run.stdout.trim().split('\n').map(line => JSON.parse(line));
    const init = frames.find(f => f.id === 1);
    assert.ok(init?.result, `initialize must be answered: ${run.stdout}`);
    const tools = frames.find(f => f.id === 2)?.result?.tools ?? [];
    const names = tools.map(t => t.name);
    // The direct runMcpServe path serves the FULL proven registry surface.
    // The bypassed central-shim path withholds the registry-only tools
    // (admission never proves without a central): list_components & friends
    // are absent there (98 tools) and present here (105).
    for (const registryOnly of ['list_components', 'get_schema', 'render', 'submit_intent']) {
      assert.ok(names.includes(registryOnly),
        `under H2A_BRIDGE_DIRECT_STDIO=1 the direct serve must expose the registry-only tool ${registryOnly}; ` +
        `a fast path that ignores registry?.directStdio routes through the central shim and withholds it ` +
        `(served ${names.length} tools: ${names.slice(0, 5).join(', ')}…)`);
    }
  });
});

// --- M-a1 part 1: initialize answers locally within budget when the central
// handshake is delayed beyond the shim handshake timeout (storm serialization).
// The central is reachable but SLOW (3s initialize delay > 1.5s shim budget):
// the first connect() attempt dies at the transport with no verified central
// answer, so the outage carve-out answers initialize locally once the
// handshake timeout (1.5s) plus the connect() cascade elapse — the answer is
// local and bounded, not stalled for the full 3s central delay or beyond the
// connect() bound. Memory tools stay withheld until a generation proves
// admission. (Title corrected per PR #1217 re-review: the local answer lands
// after the 1.5s handshake timeout and the connect() cascade, ~4.6s observed,
// not within 500ms; the assertion bounds it by the connect() budget.)
test('M-a1 part 1: initialize answers locally once the delayed central handshake times out (bounded by connect(), not stalled)', async t => {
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
      await new Promise(r => setTimeout(r, 3000));
      return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'slow-session');
    }
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{}' }] } });
  }, () => ({ registryTools: descriptor.tools, ensure: async () => {} }));
  try {
    const started = Date.now();
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await waitFrame(f, m => m.id === 'init');
    const elapsed = Date.now() - started;
    assert.equal(init.error, undefined, `initialize must not fail: ${JSON.stringify(init)}`);
    assert.ok(elapsed < 20000, `initialize must answer within the connect() bound, took ${elapsed}ms`);
    assert.equal(init.result.capabilities.tools.listChanged, true);
    // The answer must be the LOCAL one, not the central's delayed proxied
    // reply: the local answer names '@sentropic/h2a', the fixture central
    // names itself 'fixture'. This is what makes the answer local rather
    // than a stalled proxy.
    assert.equal(init.result.serverInfo?.name, '@sentropic/h2a',
      `initialize must be answered locally, not proxied from the slow central: ${JSON.stringify(init.result?.serverInfo)}`);
    // Memory tools are WITHHELD before admission: the local answer must not
    // advertise the unadmitted registry catalogue.
    f.send({ id: 'early-list', method: 'tools/list' });
    const early = await f.wait(m => m.id === 'early-list');
    const memoryNames = (early.result?.tools ?? []).filter(t => t.name.startsWith('engram_memory_'));
    assert.equal(memoryNames.length, 0, 'memory tools must be withheld before admission');
  } finally { t.mock.restoreAll(); await f.close(); }
});

// --- M-a1 part 2: a transient central outage before initialize degrades the
// shim (no exit 2) and self-heals on the same stdio process once the central
// returns. This exercises the real bridgeCentralMcpStdio path with the
// central listener down, then healed on the same address.
test('M-a1 part 2: transient central outage degrades the shim and self-heals without exit 2', async t => {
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

// --- M-a5 MAJOR: the pre-ensure probe must be LOAD-BOUNDED (resolvePingPolicy:
// 3000ms x max(1, loadavg1/cpuCount), capped at 15000ms), not a hardcoded 2s
// single ping. Behavioral pin at the policy seam: probeOwnerHealth — the
// load-bounded probe the ensure/eviction path runs before declaring an owner
// unresponsive — must derive its per-attempt timeout from resolvePingPolicy.
// We inject a fake load source and a recording ping through its options and
// assert the budget scales with load; a hardcoded 2s probe cannot express
// this. The shim's own pre-ensure call site is pinned BEHAVIORALLY by the
// next test (slow-but-alive central → ensureReplacement never runs); the
// source grep that used to sit here was removed per the PR #1217 re-review.
test('M-a5 MAJOR: pre-ensure probe timeout scales with load (resolvePingPolicy)', async () => {
  const { resolvePingPolicy, probeOwnerHealth } = await import('@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission');
  // The policy itself: 3000ms at idle, scaled by loadavg1/cpuCount, capped at
  // 15000ms. A hardcoded 2s probe sits BELOW the idle budget and can time out
  // on a healthy central under storm load.
  const idle = resolvePingPolicy({ loadSource: () => ({ oneMinute: 0, cpuCount: 4 }) });
  const loaded = resolvePingPolicy({ loadSource: () => ({ oneMinute: 32, cpuCount: 4 }) });
  assert.equal(idle.pingTimeoutMs, 3000);
  assert.equal(loaded.pingTimeoutMs, 15000, 'load factor 8 must cap at the 15000ms ceiling');
  // Behavioral: probeOwnerHealth with a saturated load source must hand the
  // scaled budget to every ping attempt, and a central that answers inside
  // the scaled budget (but past a fixed 2s) is declared healthy — never
  // unresponsive — so no eviction/ensure follows. The marker's process
  // identity is this test process (alive), so the probe reaches the pings.
  const { marker: baseMarker } = await import('./helpers/mh-l0-fixtures.js');
  const { currentIdentity } = await import('@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission');
  const liveMarker = { ...baseMarker(), pid: process.pid, processIdentity: currentIdentity() };
  const authority = { frame: currentIdentity(), domain: { canonicalRoot: liveMarker.root } };
  const record = async load => {
    const timeouts = [];
    const result = await probeOwnerHealth('/nonexistent/marker.json', { value: liveMarker }, authority, {
      loadSource: () => load,
      ping: async (_endpoint, timeoutMs) => { timeouts.push(timeoutMs); return { kind: 'generation', generation: liveMarker.generation }; }
    });
    return { timeouts, status: result.status };
  };
  const idleRun = await record({ oneMinute: 0, cpuCount: 4 });
  assert.equal(idleRun.status, 'healthy', 'a central answering inside the idle budget is healthy');
  assert.ok(idleRun.timeouts.length > 0, 'the probe must ping at least once');
  for (const ms of idleRun.timeouts) {
    assert.equal(ms, 3000, `idle probe attempt must carry the 3000ms policy budget, got ${ms}`);
  }
  const loadedRun = await record({ oneMinute: 32, cpuCount: 4 });
  assert.equal(loadedRun.status, 'healthy', 'a central answering inside the load-scaled budget is healthy');
  for (const ms of loadedRun.timeouts) {
    assert.equal(ms, 15000, `saturated probe attempt must carry the 15000ms ceiling, got ${ms}`);
  }
});

// --- M-a5 MAJOR (shim path, behavioral): the pre-ensure probe in
// shim-bridge.js must let a SLOW-BUT-ALIVE central skip ensureReplacement().
// Scenario: the central's initialize answer is delayed past the 1.5s shim
// handshake timeout (storm serialization), and its ping answers are delayed
// 2500ms — too slow for the 500ms health ping (so the shim correctly treats
// the central as unresponsive and reaches the pre-ensure probe site) but
// inside the load-bounded policy budget (>= 3000ms at idle). The probe then
// proves the generation is still alive and the shim must NOT call ensure()
// (no replacement launch). A hardcoded 2s probe would time out on the
// 2500ms-delayed ping and wrongly trigger ensureReplacement() — this test
// fails on that code (RED) and passes with resolvePingPolicy (GREEN).
test('M-a5 MAJOR: slow-but-alive central at the pre-ensure probe skips ensureReplacement (shim path)', async t => {
  // Capture the 1s recovery tick so the cascade runs exactly once.
  let tick = null;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 1000) { tick = fn; return interval(() => {}, 60_000); }
    return interval(fn, ms, ...args);
  });
  // Delay only the ping path (centralMcpPing uses global fetch; the
  // authenticated handshake uses node:http and is unaffected). The delay
  // honors the caller's AbortSignal so a too-short timeout still aborts.
  const realFetch = globalThis.fetch;
  const abortableDelay = (ms, signal) => new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error('the operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
    if (signal?.aborted) { reject(abortError()); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).includes('/_h2a-central/ping')) return realFetch(url, options);
    await abortableDelay(2500, options?.signal);
    return realFetch(url, options);
  });
  let ensureCalls = 0;
  // The central delays its initialize response by 3s (> 1.5s handshake
  // timeout): the handshake dies at the transport with no verified answer.
  const f = await fixture(async request => {
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (new URL(request.url).pathname.startsWith('/_h2a-central/lease/')) return json({ state: 'identity_disabled' });
    if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const m = await request.json();
    if (m.method === 'initialize') {
      await new Promise(r => setTimeout(r, 3000));
      return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'slow-session');
    }
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{}' }] } });
  }, () => ({ registryTools: descriptor.tools, ensure: async () => { ensureCalls++; } }));
  try {
    f.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await waitFrame(f, m => m.id === 'init');
    assert.equal(init.error, undefined, `initialize must be answered locally after the probe proves the central alive: ${JSON.stringify(init)}`);
    // The behavioral pin: the load-bounded pre-ensure probe saw the matching
    // generation through the 2500ms-delayed ping, so the shim threw the
    // handshake error instead of launching a replacement central.
    assert.equal(ensureCalls, 0,
      'a slow-but-alive central must not trigger ensureReplacement(); the pre-ensure probe must derive its timeout from resolvePingPolicy (a hardcoded 2s probe times out on the 2500ms ping and wrongly ensures)');
  } finally { t.mock.restoreAll(); await f.close(); }
});
