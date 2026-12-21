import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { prepareAuthority, currentIdentity } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import { publishState } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state';
import { createAuthenticatedServer } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http';
import { ConnectionAuthentication } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authentication';
import { marker } from './mh-l0-fixtures.js';
import { bridgeCentralMcpStdio } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client';
import { describeCatalogue } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/catalogue';
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/tools';

export const descriptor = describeCatalogue(JSON.parse(JSON.stringify(H2A_CLI_MCP_TOOL_DESCRIPTORS)));
export const json = (value, session) => new Response(JSON.stringify(value), { headers: {
  'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) } });
export async function fixture(handler, bridgeOptions = () => ({}), { centralDown = false, startBridge = bridgeCentralMcpStdio } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'mh-l3-net-'));
  const runtimeBase = join(dir, 'run'), root = join(dir, 'store'), directory = join(runtimeBase, 'h2a-mcp-central');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); fs.mkdirSync(root, { mode: 0o700 });
  let server, authority, auth, port, up = true;
  const listen = async () => {
    const listener = createAuthenticatedServer(auth, async request => {
      if (new URL(request.url).pathname === '/_h2a-central/catalogue') return json({ ...descriptor, revision: 1 });
      return handler(request);
    }).listen(centralDown ? port : 0, '127.0.0.1');
    await once(listener, 'listening'); return listener;
  };
  if (handler) {
    authority = await prepareAuthority({ directory, root, physicalPrefix: dir });
    const m = { ...marker(), root, stateDirectory: directory, authKeyReference: authority.authKeyReference, prefixId: authority.domain.prefixId,
      namespaceId: authority.domain.namespaceId, uid: process.getuid(), processIdentity: currentIdentity(), pid: process.pid };
    m.publicationEpoch.bootId = m.processIdentity.bootId;
    auth = new ConnectionAuthentication(m, authority.rootKey);
    server = await listen(); ({ port } = server.address());
    m.endpoint = `http://127.0.0.1:${port}/mcp`;
    publishState(join(directory, 'marker.json'), m, 'marker');
    // A fixture that models an OUTAGE stops listening: a thrown handler still
    // answers (a typed refusal), which is a reachable central, not a down one.
    // `heal()` restores the listener on the SAME address, so the published
    // marker keeps pointing at it and a reconnect proves recovery, not a restart.
    if (centralDown) { server.closeAllConnections(); await new Promise(r => server.close(r)); up = false; }
  }
  const frames = [], input = new PassThrough(), output = new PassThrough(), abort = new AbortController();
  const reader = createInterface({ input: output }); reader.on('line', line => frames.push(JSON.parse(line)));
  const endpoint = port ? `http://127.0.0.1:${port}/mcp` : 'http://127.0.0.1:1/mcp';
  const running = startBridge({ endpoint, runtimeBase, stdin: input, stdout: output, signal: abort.signal, workspaceRoot: dir,
    ...bridgeOptions({ dir, root, runtimeBase }) });
  let failure; void running.catch(e => { failure = e; });
  const wait = async predicate => {
    for (let i = 0; i < 200; i++) { const found = frames.find(predicate); if (found) return found; if (failure) throw failure; await new Promise(r => setTimeout(r, 5)); }
    assert.fail('expected frame: ' + JSON.stringify(frames));
  };
  return { dir, frames, input, output, running, heal: async () => { if (up) return; server = await listen(); up = true; },
    send: message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'),
    wait, async close() { abort.abort(); input.end(); await running.catch(() => {}); reader.close(); output.end();
      if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
      fs.rmSync(dir, { recursive: true, force: true }); } };
}
