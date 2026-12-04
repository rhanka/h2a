import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { createLocalStore, runCli } from '../dist/index.js';
import { identityKeyPaths } from '../dist/runtime/identity/live.js';
import { ensureDurableDirectory } from '../dist/runtime/identity/durable.js';
import { readOperatorJournal } from '../dist/runtime/identity/operator-grant.js';
import { createMcpServer } from '../dist/runtime/mcp/server.js';
import { deriveTrustWorkspaceId, readTrustMachineId } from '../dist/runtime/onboarding-core.js';
import { resolveConductorTrustContextSync } from '@sentropic/h2a-runtime/conductor-trust';
import { subcontractorPaths, writeHarnessGrant } from '../dist/runtime/subcontractors/grants.js';
import { runSubcontractorOperation } from '../dist/runtime/subcontractors/service.js';
import { fixtureIdentity } from './helpers/identity-proof-fixture.mjs';

const machine = '0123456789abcdef0123456789abcdef';
const privateKey = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
const OFFICER = 'codex:controls:fixture0101';
const HOLDER = 'codex:project:fixture0102';
const OTHER = 'codex:other:fixture0103';
const NAME = 'Test-Conductor';
const REASON = 'synthetic lot';
const conductorCaps = ['folder.trust', 'hook.review', 'hook.activate', 'seat.read', 'seat.request', 'seat.release',
  'quota.reserve', 'agent.launch', 'audit.read'];

function fixture(t, machineId = machine) {
  const stage = process.env.H2A_TEST_STATE_ROOT ?? resolve(import.meta.dirname, '../../../.tmp/subcontractor-tests');
  mkdirSync(stage, { recursive: true });
  const dir = mkdtempSync(join(stage, 'subcontractor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'store');
  const home = join(dir, 'home');
  const workspace = join(dir, 'project');
  const foreign = join(dir, 'other');
  const control = join(dir, 'control');
  for (const path of [workspace, foreign, control]) {
    const git = spawnSync('git', ['init', '--quiet', path], { encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  }
  mkdirSync(home);
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_STATE_HOME: join(dir, 'state'), XDG_RUNTIME_DIR: join(dir, 'run'), H2A_ROOT: root, H2A_SESSION_CLASS: 'agent' };
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const store = createLocalStore({ root });
  const paths = subcontractorPaths(store);
  const owner = privateKey();
  const now = Date.now();
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + 86400000).toISOString();
  const contexts = new Map();
  const sessionPath = instance => join(root, 'presence', `${instance.split(':').at(-1)}.json`);
  function addActor(instance, name, path) {
    fixtureIdentity(root, instance, `uuid-${name}`);
    mkdirSync(join(root, 'presence'), { recursive: true });
    const sessionId = `session-${instance.split(':').at(-1)}`;
    writeFileSync(sessionPath(instance), JSON.stringify({ instance, name, state: 'active', sessionId, heartbeatAt: at,
      workspace: { id: deriveTrustWorkspaceId(machineId, path), path } }), { mode: 0o600 });
    const identity = resolveConductorTrustContextSync(env, instance, now, root, machineId, false);
    const signer = { instance, privateKeyPem: readFileSync(identityKeyPaths(root, instance).privateKeyPath, 'utf8') };
    contexts.set(instance, { signer, identity, sessionId });
    return signer;
  }
  addActor(HOLDER, NAME, workspace);
  addActor(OTHER, 'Other-Conductor', foreign);
  addActor(OFFICER, 'Test-Swarm', control);
  ensureDurableDirectory(paths.dir);
  const issue = (instance, capability) => writeHarnessGrant(store, paths, owner, at, { identity: contexts.get(instance).identity, capability, expiresAt });
  for (const cap of conductorCaps) issue(HOLDER, cap);
  for (const cap of ['audit.workstation', 'seat.assign']) issue(OFFICER, cap);
  for (const cap of ['audit.read', 'seat.request']) issue(OTHER, cap);
  const scope = contexts.get(HOLDER).identity.workspaceId;
  const foreignScope = contexts.get(OTHER).identity.workspaceId;
  writeHarnessGrant(store, paths, owner, at, { reserve: { pools: { codex: 1 }, caps: { [scope]: 2, [foreignScope]: 1 } } });

  const hookFile = join(workspace, 'hook-fixture.json');
  writeFileSync(hookFile, '{}');
  let hook = { key: 'example-hook', currentHash: 'digest-1', source: 'project', sourcePath: hookFile,
    trustStatus: 'untrusted', enabled: true, command: 'echo example' };
  let calls = 0;
  let launched = 0;
  let worker;
  const hooks = {
    async list() { calls++; return hook ? [{ ...hook }] : []; },
    async decide(_workspace, key, digest, enabled) {
      assert.equal(hook.key, key);
      assert.equal(hook.currentHash, digest);
      hook.enabled = enabled;
      if (enabled) hook.trustStatus = 'trusted';
    },
  };
  const options = { store, trustDeps: { env, machineId, now: () => now, startLockPath: join(env.XDG_RUNTIME_DIR, 'agy.lock') },
    hooks, channel: 'mcp', launch: async () => {
      launched++;
      worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      t.after(() => worker.kill());
      return { ok: true, state: 'started', session: { pid: worker.pid } };
    } };
  const act = (action, args = {}, instance = HOLDER, caller = contexts.get(instance)) =>
    runSubcontractorOperation({ ...options, caller: () => caller }, { action, reason: REASON, ...args });
  return { dir, root, env, workspace, foreign, control, store, paths, owner, at, contexts, issue, scope, act,
    addActor, sessionPath, get hook() { return hook; }, set hook(value) { hook = value; },
    get calls() { return calls; }, get launched() { return launched; }, get worker() { return worker; } };
}

async function assertDenied(pending, pattern) {
  const result = await pending;
  assert.match(result.error ?? '', pattern, JSON.stringify(result));
}

test('all folder adapters are scoped and the signed conductor journal records applied and denied writes', async t => {
  const x = fixture(t);
  const vibeHome = join(x.env.HOME, '.vibe');
  mkdirSync(vibeHome);
  const vibeFile = join(vibeHome, 'trusted_folders.toml');
  writeFileSync(vibeFile, 'trusted = [\n    "example-directory",\n]\nuntrusted = []\n', { mode: 0o600 });
  for (const profile of ['codex', 'muse', 'claude', 'vibe', 'agy']) {
    await assertDenied(x.act('trust', { profile, workspace: x.foreign }), /outside/);
    assert.deepEqual(await x.act('trust', { profile }), { profile, trust: 'trusted' });
  }
  assert.match(readFileSync(join(x.env.CODEX_HOME, 'config.toml'), 'utf8'), /trust_level = "trusted"/);
  assert.match(readFileSync(vibeFile, 'utf8'), /example-directory/);
  const audit = await x.act('audit');
  assert.equal(audit.events.filter(event => event.action === 'trust' && event.phase === 'applied').length, 5);
  assert.equal(audit.events.filter(event => event.action === 'trust' && event.phase === 'denied').length, 5);
  assert.ok(audit.events.every(event => event.actor.scope === x.scope && event.actor.conductorName === NAME && event.at &&
    Object.hasOwn(event, 'before') && Object.hasOwn(event, 'after')));
  await assertDenied(x.act('audit', { workspace: x.foreign }), /outside/);
  await assertDenied(x.act('audit.workstation'), /audit.workstation grant/);
  const outside = await x.act('audit', {}, OTHER);
  assert.deepEqual(outside.events, []);
  const complete = await x.act('audit.workstation', {}, OFFICER);
  assert.ok(complete.events.some(event => event.actor.instance === OTHER));
  assert.ok(complete.events.some(event => event.actor.instance === HOLDER));
});

test('hook decisions bind the diff and digest, while launch needs an assigned lease and native activation', async t => {
  const x = fixture(t);
  const key = x.hook.key;
  const digest = x.hook.currentHash;
  const profile = 'codex';
  await x.act('trust', { profile });
  for (const action of ['hooks.list', 'hooks.approve', 'hooks.refuse', 'hooks.activate']) {
    await assertDenied(x.act(action, { profile, key, digest, workspace: x.foreign }), /outside/);
  }
  assert.equal(x.calls, 0);
  const listing = await x.act('hooks.list', { profile });
  assert.match(listing.hooks[0].diff, /\+ command: "echo example"/);
  await assertDenied(x.act('hooks.activate', { profile, key, digest }), /must be approved/);
  assert.equal((await x.act('hooks.approve', { profile, key, digest })).decision, 'approved');
  const seat = await x.act('seat.request', { name: 'example-agent', profile });
  assert.equal(seat.state, 'requested');
  const launch = { lease: seat.id, prompt: 'Example prompt for a fictitious task' };
  await assertDenied(x.act('launch', launch), /Swarm-assigned/);
  await assertDenied(x.act('seat.apply', { lease: seat.id }), /seat.assign grant/);
  assert.equal((await x.act('seat.apply', { lease: seat.id }, OFFICER)).state, 'assigned');
  await assertDenied(x.act('launch', { ...launch, workspace: x.foreign }), /outside/);
  await assertDenied(x.act('launch', launch), /review and activation/);
  assert.equal((await x.act('hooks.activate', { profile, key, digest })).native, 'trusted');
  x.hook.currentHash = 'digest-2';
  x.hook.command = 'echo changed';
  const diff = (await x.act('hooks.list', { profile })).hooks[0].diff;
  assert.match(diff, /- command: "echo example"\n\+ command: "echo changed"/);
  await assertDenied(x.act('hooks.approve', { profile, key, digest }), /hook changed/);
  await assertDenied(x.act('launch', launch), /review and activation/);
  const refuse = await x.act('hooks.refuse', { profile, key, digest: x.hook.currentHash });
  assert.equal(refuse.decision, 'refused');
  assert.equal(x.hook.enabled, false);
  await assertDenied(x.act('hooks.activate', { profile, key, digest: x.hook.currentHash }), /must be approved/);
  await x.act('hooks.approve', { profile, key, digest: x.hook.currentHash });
  await x.act('hooks.activate', { profile, key, digest: x.hook.currentHash });
  assert.equal((await x.act('launch', launch)).state, 'started');
  assert.equal((await x.act('launch', launch)).state, 'started');
  assert.equal(x.launched, 1);
  assert.equal((await x.act('seat.release', { lease: seat.id })).state, 'release-requested');
  await assertDenied(x.act('seat.apply', { lease: seat.id }, OFFICER), /live or unresolved launch/);
  const stopped = once(x.worker, 'exit');
  x.worker.kill();
  await stopped;
  assert.equal((await x.act('seat.apply', { lease: seat.id }, OFFICER)).state, 'released');
  const events = (await x.act('audit')).events;
  for (const action of ['hooks.list', 'hooks.approve', 'hooks.refuse', 'hooks.activate', 'launch', 'seat.request', 'seat.release', 'seat.apply']) {
    assert.ok(events.some(event => event.action === action && event.phase === 'applied'), action);
  }
});

test('the common reserve assigns its last unit once and refuses foreign and owner operations', async t => {
  const x = fixture(t);
  const profile = 'codex';
  for (const [action, input] of [['seat.read', {}], ['seat.request', { name: 'example', profile }], ['seat.release', { lease: 'distant' }]]) {
    await assertDenied(x.act(action, { ...input, workspace: x.foreign }), /outside/);
  }
  await assertDenied(x.act('seat.request', { profile, name: 'too-large', units: 2 }), /exceeds/);
  for (const action of ['seat.purchase', 'seat.cap', 'seat.transfer']) await assertDenied(x.act(action), /owner operations/);
  const first = await x.act('seat.request', { profile, name: 'one' });
  const second = await x.act('seat.request', { profile, name: 'two' }, OTHER);
  const applied = await Promise.all([first, second].map(seat => x.act('seat.apply', { lease: seat.id }, OFFICER)));
  assert.equal(applied.filter(result => result.state === 'assigned').length, 1);
  assert.equal(applied.filter(result => /no free/.test(result.error ?? '')).length, 1);
  await assertDenied(x.act('seat.release', { lease: second.id }), /outside/);
  const view = await x.act('seat.read');
  assert.equal(view.free.codex, 0);
  assert.deepEqual(view.seats.map(seat => seat.id), [first.id]);
});

test('identity proof, stale presence, tampered grant and signed revocation all fail closed', async t => {
  const x = fixture(t);
  const caller = x.contexts.get(HOLDER);
  const before = await x.act('seat.read');
  assert.equal(before.cap, 2);
  const presence = JSON.parse(readFileSync(x.sessionPath(HOLDER), 'utf8'));
  presence.sessionId = 'restored-fixture-session';
  writeFileSync(x.sessionPath(HOLDER), JSON.stringify(presence));
  await assertDenied(x.act('seat.read'), /superseded/);
  caller.sessionId = presence.sessionId;
  assert.equal((await x.act('seat.read')).cap, 2);
  await assertDenied(x.act('seat.read', {}, HOLDER, { ...caller, signer: { instance: HOLDER, privateKeyPem: privateKey() } }), /does not possess/);
  await assertDenied(x.act('seat.read', {}, HOLDER, { ...caller, sessionId: 'former-session' }), /superseded/);
  const grant = x.issue(HOLDER, 'folder.trust');
  const grants = readFileSync(x.paths.grants, 'utf8');
  writeFileSync(x.paths.grants, grants.replace('"expiresAt":', '"tampered":'));
  await assertDenied(x.act('trust', { profile: 'codex' }), /signature is invalid/);
  writeFileSync(x.paths.grants, grants);
  const folderGrants = readOperatorJournal(x.paths.grants).map(event => event.body).filter(event => event.capability === 'folder.trust');
  assert.ok(folderGrants.some(event => event.id === grant.id));
  for (const event of folderGrants) writeHarnessGrant(x.store, x.paths, x.owner, x.at, { revoke: event.id });
  await assertDenied(x.act('trust', { profile: 'codex' }), /owner-signed folder.trust grant/);
  rmSync(x.sessionPath(HOLDER));
  await assertDenied(x.act('seat.read'), /no fresh presence/);
});

test('the CLI and MCP dispatch use the same evaluator and deny in-scope identity substitution', async t => {
  const machineId = readTrustMachineId();
  assert.ok(machineId);
  const x = fixture(t, machineId);
  let out = '';
  let stderr = '';
  const streams = { cwd: () => x.workspace, stdout: { write: value => { out += value; } }, stderr: { write: value => { stderr += value; } } };
  const cli = await runCli(['subcontractor', 'trust', '--as', HOLDER, '--root', x.root, '--workspace', x.workspace,
    '--reason', REASON, '--profile', 'codex'], streams, { env: x.env });
  assert.equal(cli, 0, stdoutOrError(out, stderr));
  assert.equal(JSON.parse(out).trust, 'trusted');
  const saved = Object.fromEntries(Object.keys(x.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, x.env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = createMcpServer({ root: x.root, workspaceRoot: x.workspace, store: x.store, sendContext: x.contexts.get(HOLDER).signer });
  const names = server.listTools().map(tool => tool.name);
  assert.ok(names.includes('h2a_trust') && names.includes('h2a_subcontractor_launch'));
  await assertDenied(server.callTool('h2a_trust', { workspace: x.foreign, reason: REASON, profile: 'codex', as: OTHER }), /outside/);
  const audit = await server.callTool('h2a_subcontractor_audit', { reason: REASON });
  assert.ok(audit.events.some(event => event.channel === 'cli' && event.phase === 'applied'));
  assert.ok(audit.events.some(event => event.channel === 'mcp' && event.phase === 'denied'));
});

function stdoutOrError(stdout, stderr) { return stderr || stdout; }
