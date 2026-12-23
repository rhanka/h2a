import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { prepareCentralMcpForLaunch } from '../../h2a-runtime/dist/central-mcp.js';
import { setH2aConfig } from '../../h2a-runtime/dist/config.js';
import { bridgeCentralMcpStdio } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client';
import { centralMcpClientEndpoint } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery';
import { currentIdentity, prepareAuthority } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import { createAuthenticatedServer } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http';
import { ConnectionAuthentication } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authentication';
import { recordGenerationEnd } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/generation-end';
import { marker } from './helpers/mh-l0-fixtures.js';
import { descriptor, json } from './helpers/mh-l3-network.js';

test('live-bridge-and-lane-launch-follow-central-to-new-port', { timeout: 30000 }, t => follow(t, false));
test('idle bridge follows a new publication after exhausting the dead owner budget', { timeout: 30000 }, t => follow(t, true));

async function follow(t, idle) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-follow-'));
  const runtimeBase = join(dir, 'run'), root = join(dir, 'store');
  const directory = join(runtimeBase, 'h2a-mcp-central');
  const saved = { ...process.env };
  const servers = [], calls = [];
  const stdin = new PassThrough(), stdout = new PassThrough();
  let running;
  t.after(async () => {
    stdin.end();
    await running;
    for (const server of servers) if (server.listening) await stop(server);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  Object.assign(process.env, { REMOTE_CLI_CONFIG_HOME: dir, XDG_STATE_HOME: dir, PATH: dir });
  // Only the fixture host setup command can run. Capture what a lane inherits.
  writeFileSync(join(dir, 'h2a'), '#!/bin/sh\n[ "$1" = host ] && echo "$H2A_MCP_CENTRAL_ENDPOINT" > "$6"\n', { mode: 0o700 });
  const authority = await prepareAuthority({ directory, root, physicalPrefix: dir });
  const identity = currentIdentity();
  const stop = async server => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    recordGenerationEnd(server.publication, authority.rootKey);
  };
  // Reserve distinct loopback ports before retiring any listener.
  for (const n of [1, 2, 3]) {
    const publication = { ...marker(), root, stateDirectory: directory, authKeyReference: authority.authKeyReference,
      prefixId: authority.domain.prefixId, namespaceId: authority.domain.namespaceId, uid: process.getuid(),
      pid: process.pid, processIdentity: identity, generation: randomUUID(),
      publicationEpoch: { bootId: identity.bootId, counter: n } };
    const server = createAuthenticatedServer(new ConnectionAuthentication(publication, authority.rootKey), async request => {
      if (new URL(request.url).pathname === '/_h2a-central/catalogue') return json({ ...descriptor, revision: 1 });
      if (request.method === 'GET') return new Response(': ready\n\n', { headers: { 'content-type': 'text/event-stream' } });
      if (request.method === 'DELETE') return new Response(null, { status: 204 });
      const m = await request.json();
      if (m.method === 'initialize') return json({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18' } }, 'session-' + n);
      if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
      calls.push([n, m.params.name]);
      return json({ jsonrpc: '2.0', id: m.id, result: { generation: n, session: request.headers.get('mcp-session-id') } });
    }).listen(0, '127.0.0.1');
    server.publication = publication;
    servers.push(server);
    await once(server, 'listening');
    publication.endpoint = 'http://127.0.0.1:' + server.address().port + '/mcp';
  }
  const [one, two, three] = servers;
  const publish = server => writeFileSync(join(directory, 'marker.json'), JSON.stringify(server.publication), { mode: 0o600 });
  publish(one);
  setH2aConfig({ central: { enabled: true, endpoint: one.publication.endpoint } });
  const launch = () => prepareCentralMcpForLaunch({ profile: 'claude', cwd: dir, paths: { runtimeBase } });
  assert.equal((await launch()).endpoint, one.publication.endpoint);

  let now = Date.now(), id = 0, tick, attempts = 0;
  const clock = {
    now: () => now,
    setInterval(fn, ms) {
      assert.equal(ms, 1000);
      tick = fn;
      return { unref() {} };
    },
    clearInterval() { tick = undefined; }
  };
  const reader = createInterface({ input: stdout });
  const rpc = async (method, params) => {
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    for (;;) {
      const frame = JSON.parse((await once(reader, 'line'))[0]);
      if (frame.id === id) return frame.error ?? frame.result;
    }
  };
  const tool = (name = 'h2a_identity_status', args = {}) => rpc('tools/call', { name, arguments: args });
  running = bridgeCentralMcpStdio({ runtimeBase, stdin, stdout, workspaceRoot: dir, clock,
    ensure: async () => { attempts++; throw new Error('fixture relaunch failed'); } });
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal((await tool()).generation, 1);
  await stop(one);
  publish(two);
  now += 100;
  const firstAfterRestart = await tool();
  now += 2000;
  assert.equal((await tool()).generation, 2);

  await stop(two);
  assert.equal((await tool()).data.code, 'central_unavailable');
  if (idle) {
    // A stale process incarnation proves death without signalling a process.
    publish({ publication: { ...two.publication, processIdentity: { ...identity, startTime: identity.startTime + 1 } } });
    for (const advance of [1100, 1100, 2100, 4100]) {
      now += advance;
      assert.equal((await tool()).data.code, 'central_unavailable');
    }
    assert.equal(attempts, 3);
  } else {
    now += 61000;
    assert.equal((await tool()).data.code, 'central_unavailable');
    assert.equal(attempts, 0);
  }
  publish(three);
  now += 1000;
  if (idle) {
    const gap = once(reader, 'line', { signal: AbortSignal.timeout(5000) });
    await tick();
    assert.equal(JSON.parse((await gap)[0]).params.reason, 'generation_replaced');
  }
  const status = await tool();
  const lane = await tool('h2a_run', { profile: 'claude', name: 'fixture-lane', workspace: dir, prompt: 'Fixture', background: true });
  const inherited = { ...process.env };
  const prepared = await launch();
  const third = { generation: 3, session: 'session-3' };
  assert.deepEqual({ firstAfterRestart, status, lane, prepared }, {
    firstAfterRestart: { generation: 2, session: 'session-2' }, status: third, lane: third,
    prepared: { status: 'central', generation: three.publication.generation, endpoint: three.publication.endpoint }
  });
  assert.equal(readFileSync(join(dir, '.mcp.json'), 'utf8').trim(), three.publication.endpoint);
  assert.equal(centralMcpClientEndpoint(inherited, { runtimeBase }).args[2], three.publication.endpoint);
  assert.deepEqual(calls.filter(([, name]) => name === 'h2a_run'), [[3, 'h2a_run']]);
  assert.equal(attempts, idle ? 3 : 0);

  const fixed = { ...three.publication, endpointMode: 'fixed',
    handoverCapabilities: { ...three.publication.handoverCapabilities, endpointPinned: true } };
  publish({ publication: fixed });
  assert.throws(() => centralMcpClientEndpoint(inherited, { runtimeBase }), /does not match/);
  assert.equal((await launch()).status, 'degraded');
}
