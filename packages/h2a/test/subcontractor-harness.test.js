import { fixtureAttachment, fixtureCommit, seedVerifiedClaim } from "./helpers/claim-history.js";
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { createLocalStore, runCli } from '../dist/index.js';
import { identityKeyPaths } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live';
import { ensureDurableDirectory } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/durable';
import { readOperatorJournal } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/operator-grant';
import { durableWorkspaceId, resolveLocalRepoBinding, resolveLocalWorkspace } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id';
import { observeProcess } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import { readBootId } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity';
import { readTrustLedgerSync } from '../../h2a-runtime/dist/trust-ledger.js';
import { createMcpServer } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server';
import { deriveTrustWorkspaceId } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core';
import { resolveConductorTrustContextSync } from '@sentropic/h2a-runtime/conductor-trust';
import { TRUST_POLICY_BASE } from '../../h2a-runtime/dist/trust-policy.js';
import { ALL_CAPABILITIES, subcontractorPaths, writeHarnessGrant } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/subcontractors/grants';
import { runSubcontractorOperation } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/subcontractors/service';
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

function fixture(t) {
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
    // A commit binds the repo for the role proof (#913 inc 7): an unborn HEAD
    // has no local repo binding, so no presence could ever prove the role.
    fixtureCommit(path);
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
  const sessionPath = instance => join(root, 'presence', `session-${instance.split(':').at(-1)}.json`);
  function addActor(instance, name, path) {
    fixtureIdentity(root, instance, `uuid-${name}`);
    mkdirSync(join(root, 'presence'), { recursive: true });
    const sessionId = `session-${instance.split(':').at(-1)}`;
    writeFileSync(sessionPath(instance), JSON.stringify({ instance, name, state: 'live', sessionId, heartbeatAt: at,
      startedAt: at, pid: process.pid, startTime: observeProcess(process.pid).startTime, bootId: readBootId(),
      ...fixtureAttachment(instance),
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
      workspace: { id: resolveLocalWorkspace(path).id, path, host: 'codex', label: name } }), { mode: 0o600 });
    const identity = resolveConductorTrustContextSync(env, instance, now, root, machine, false);
    const signer = { instance, privateKeyPem: readFileSync(identityKeyPaths(root, instance).privateKeyPath, 'utf8') };
    contexts.set(instance, { signer, identity, sessionId });
    return signer;
  }
  addActor(HOLDER, NAME, workspace);
  const holderBinding = resolveLocalRepoBinding(workspace, machine);
  assert.ok(holderBinding && !holderBinding.isLinkedWorktree, 'holder main-root binding');
  seedVerifiedClaim(root, { type: 'claim', workspaceId: holderBinding.workspaceId, instance: HOLDER,
    sessionId: contexts.get(HOLDER).sessionId, at, gitCommonDir: holderBinding.gitCommonDir });
  addActor(OTHER, 'Other-Conductor', foreign);
  addActor(OFFICER, 'Test-Swarm', control);
  const attachCli = instance => {
    const session = JSON.parse(readFileSync(sessionPath(instance), 'utf8'));
    session.launchContext = { cwd: session.workspace.path, command: 'fixture', nativePty: { session: 'fixture-terminal', cliPid: process.ppid } };
    writeFileSync(sessionPath(instance), JSON.stringify(session));
  };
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
  const options = { store, trustDeps: { env, machineId: machine, now: () => Date.now(), startLockPath: join(env.XDG_RUNTIME_DIR, 'agy.lock'),
    // The protected owner-policy read is covered by its own suite; this one pins
    // folder adapters and the journal, so it injects the documented base policy
    // instead of depending on the runner's /home ownership.
    trustPolicy: TRUST_POLICY_BASE },
    hooks, channel: 'mcp', launch: async () => {
      launched++;
      worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      t.after(() => worker.kill());
      return { ok: true, state: 'started', session: { pid: worker.pid } };
    } };
  const act = (action, args = {}, instance = HOLDER, caller = contexts.get(instance)) =>
    runSubcontractorOperation({ ...options, caller: () => caller }, { action, reason: REASON, ...args });
  return { dir, root, env, workspace, foreign, control, store, paths, owner, at, contexts, issue, scope, act, attachCli, options,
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
  for (const profile of ['codex', 'muse', 'claude', 'vibe']) {
    await assertDenied(x.act('trust', { profile, workspace: x.foreign }), /outside/);
    assert.deepEqual(await x.act('trust', { profile }), { profile, trust: 'trusted' });
  }
  // A conductor agy approval records a repo-bound ledger grant through the
  // inc 6 writer behind the inc 7 role proof; settings.json stays untouched.
  await assertDenied(x.act('trust', { profile: 'agy', workspace: x.foreign }), /outside/);
  assert.deepEqual(await x.act('trust', { profile: 'agy' }), { profile: 'agy', trust: 'trusted' });
  const ledger = readTrustLedgerSync({ env: x.env }).grants.filter(grant => grant.profile === 'agy' && grant.state === 'active');
  assert.equal(ledger.length, 1, 'the agy approval is an active ledger grant');
  assert.equal(ledger[0].path, realpathSync(x.workspace));
  assert.equal(ledger[0].grantor.actor, HOLDER);
  assert.equal(existsSync(join(x.env.HOME, '.gemini', 'antigravity-cli', 'settings.json')), false);
  assert.match(readFileSync(join(x.env.CODEX_HOME, 'config.toml'), 'utf8'), /trust_level = "trusted"/);
  assert.match(readFileSync(vibeFile, 'utf8'), /example-directory/);
  const audit = await x.act('audit');
  assert.equal(audit.events.filter(event => event.action === 'trust' && event.phase === 'applied').length, 5);
  assert.equal(audit.events.filter(event => event.action === 'trust' && event.phase === 'denied').length, 5);
  assert.equal(audit.events.filter(event => event.action === 'trust' && event.phase === 'uncertain').length, 0);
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
  const originalSessionId = presence.sessionId;
  presence.sessionId = 'restored-fixture-session';
  writeFileSync(x.sessionPath(HOLDER), JSON.stringify(presence));
  await assertDenied(x.act('seat.read'), /superseded/);
  caller.sessionId = presence.sessionId;
  assert.equal((await x.act('seat.read')).cap, 2);
  await assertDenied(x.act('seat.read', {}, HOLDER, { ...caller, signer: { instance: HOLDER, privateKeyPem: privateKey() } }), /does not possess/);
  await assertDenied(x.act('seat.read', {}, HOLDER, { ...caller, sessionId: 'former-session' }), /superseded/);
  // Restore the claimed sessionId before testing trust (v1 claims are sessionId-bound).
  presence.sessionId = originalSessionId;
  writeFileSync(x.sessionPath(HOLDER), JSON.stringify(presence));
  caller.sessionId = originalSessionId;
  const grant = x.issue(HOLDER, 'folder.trust');
  const grants = readFileSync(x.paths.grants, 'utf8');
  writeFileSync(x.paths.grants, grants.replace('"expiresAt":', '"tampered":'));
  await assertDenied(x.act('trust', { profile: 'codex' }), /signature is invalid/);
  writeFileSync(x.paths.grants, grants);
  const folderGrants = readOperatorJournal(x.paths.grants).map(event => event.body).filter(event => event.capability === 'folder.trust');
  assert.ok(folderGrants.some(event => event.id === grant.id));
  for (const event of folderGrants) writeHarnessGrant(x.store, x.paths, x.owner, x.at, { revoke: event.id });
  // Inc 7 retired folder.trust for h2a_trust: with every signed grant revoked
  // the role-proven conductor still grants, while other caps keep their gate
  // (seat.read above was still refused on a superseded session).
  assert.deepEqual(await x.act('trust', { profile: 'codex' }), { profile: 'codex', trust: 'trusted' });
  rmSync(x.sessionPath(HOLDER));
  await assertDenied(x.act('seat.read'), /no fresh presence/);
});

async function cli(x, args, options = {}) {
  let out = '';
  let stderr = '';
  const streams = { cwd: () => x.workspace, stdout: { write: value => { out += value; } }, stderr: { write: value => { stderr += value; } } };
  const code = await runCli(['subcontractor', ...args, '--root', x.root, '--reason', REASON], streams,
    { env: x.env, subcontractorMachineId: machine, subcontractorTrustPolicy: TRUST_POLICY_BASE, ...options });
  return { code, out, stderr };
}

function ownerCli(x, args) {
  const ownerFile = join(x.dir, 'fixture-owner.pem');
  writeFileSync(ownerFile, x.owner, { mode: 0o600 });
  return cli(x, [...args, '--owner-key', ownerFile], { env: { ...x.env, H2A_SESSION_CLASS: undefined },
    ttys: { stdin: true, stdout: true } });
}

function mcp(x, options = {}) {
  return createMcpServer({ root: x.root, workspaceRoot: x.workspace, store: x.store,
    sendContext: x.contexts.get(HOLDER).signer, subcontractor: { trustDeps: x.options.trustDeps, hooks: x.options.hooks }, ...options });
}

test('the CLI signer belongs to the calling session even without H2A_INSTANCE', async t => {
  const x = fixture(t);
  x.attachCli(OTHER);
  for (const env of [x.env, { ...x.env, H2A_INSTANCE: HOLDER }]) {
    const refusal = await cli(x, ['seat.read', '--as', HOLDER], { env });
    assert.equal(refusal.code, 1);
    assert.match(JSON.parse(refusal.out).error, /live signing session/);
  }
  const own = await cli(x, ['audit']);
  assert.equal(own.code, 0, own.stderr || own.out);
  assert.deepEqual(JSON.parse(own.out).events, []);
});

test('h2a_run and subcontractor launch share seat, hook and journal admission', async t => {
  const x = fixture(t);
  const delegation = { origin: 'mcp:h2a_run', delegatorInstance: HOLDER, delegatorTmuxSession: 'fixture-terminal' };
  const server = mcp(x, { delegationContext: () => delegation, runExecutor: request => {
    assert.deepEqual(request.delegation, delegation);
    return x.options.launch(request);
  } });
  const profile = 'codex';
  const name = 'fixture-run';
  assert.equal((await x.act('trust', { profile })).trust, 'trusted');
  const seat = await x.act('seat.request', { profile, name });
  const args = { profile, name, workspace: x.workspace, prompt: 'Fictitious instruction', background: true, gateway: 'off' };
  await assertDenied(server.callTool('h2a_run', args), /Swarm-assigned/);
  assert.equal((await x.act('seat.apply', { lease: seat.id }, OFFICER)).state, 'assigned');
  await assertDenied(server.callTool('h2a_run', args), /review and activation/);
  assert.equal(x.launched, 0);
  const hook = { profile, key: x.hook.key, digest: x.hook.currentHash };
  assert.equal((await x.act('hooks.approve', hook)).decision, 'approved');
  assert.equal((await x.act('hooks.activate', hook)).native, 'trusted');
  assert.equal((await server.callTool('h2a_run', args)).state, 'started');
  assert.equal((await server.callTool('h2a_subcontractor_launch', { lease: seat.id, prompt: args.prompt, reason: REASON })).state, 'started');
  assert.equal(x.launched, 1);
  const events = (await x.act('audit')).events.filter(event => event.action === 'launch');
  assert.deepEqual(events.map(event => event.phase), ['denied', 'denied', 'admitted', 'applied', 'applied']);
  assert.ok(events.every(event => event.channel === 'mcp' && event.workspaceScope === x.scope));
  assert.equal(events[3].after.lease, seat.id);
});

test('scoped audit shows owner changes and unreadable instructions and authenticates seat results', async t => {
  const x = fixture(t);
  x.attachCli(HOLDER);
  const issued = await ownerCli(x, ['grant', '--as', HOLDER, '--capability', 'folder.trust', '--expires', new Date(Date.now() + 60_000).toISOString()]);
  assert.equal(issued.code, 0, issued.stderr || issued.out);
  const grant = JSON.parse(issued.out);
  const revoked = await ownerCli(x, ['revoke', '--grant-id', grant.id]);
  assert.equal(revoked.code, 0, revoked.stderr || revoked.out);
  const missing = await cli(x, ['launch', '--lease', 'fixture-seat', '--prompt-file', join(x.dir, 'missing-instruction')]);
  assert.equal(missing.code, 1);
  assert.match(JSON.parse(missing.out).error, /instruction file/);
  const audit = (await x.act('audit')).events;
  assert.deepEqual(audit.filter(event => event.action.startsWith('owner.')).map(event => [event.action, event.phase, event.workspaceScope]), [
    ['owner.grant', 'admitted', x.scope], ['owner.grant', 'applied', x.scope],
    ['owner.revoke', 'admitted', x.scope], ['owner.revoke', 'applied', x.scope],
  ]);
  assert.match(audit.find(event => event.action === 'launch' && event.phase === 'denied').after.error, /instruction file/);
  assert.deepEqual((await x.act('audit', {}, OTHER)).events, []);

  const seat = await x.act('seat.request', { profile: 'codex', name: 'fixture-seat' });
  assert.deepEqual((await x.act('seat.read')).seats, [seat]);
  const events = readOperatorJournal(x.paths.audit);
  events.find(event => event.action === 'seat.request' && event.phase === 'applied').after.units += 1;
  writeFileSync(x.paths.audit, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  await assertDenied(x.act('seat.read'), /seat audit state failed authentication/);
  await assertDenied(x.act('seat.apply', { lease: seat.id }, OFFICER), /seat audit state failed authentication/);
});

test('future spending and publication capabilities stay in the catalogue without signed exercise', async t => {
  const x = fixture(t);
  const catalogueOnly = ['budget.spend', 'publish.page', 'publish.artifact', 'publish.external'];
  const before = readFileSync(x.paths.grants, 'utf8');
  for (const capability of catalogueOnly) {
    assert.ok(ALL_CAPABILITIES.includes(capability));
    const result = await ownerCli(x, ['grant', '--as', HOLDER, '--capability', capability, '--expires', new Date(Date.now() + 60_000).toISOString()]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /exercisable --capability/);
  }
  assert.equal(readFileSync(x.paths.grants, 'utf8'), before);
});

test('the CLI and MCP share the evaluator with a fictitious machine identity', async t => {
  const x = fixture(t);
  x.attachCli(HOLDER);
  const result = await cli(x, ['trust', '--as', HOLDER, '--workspace', x.workspace, '--profile', 'codex']);
  assert.equal(result.code, 0, result.stderr || result.out);
  assert.equal(JSON.parse(result.out).trust, 'trusted');
  const server = mcp(x);
  const names = server.listTools().map(tool => tool.name);
  assert.ok(names.includes('h2a_trust') && names.includes('h2a_subcontractor_launch'));
  // The MCP server here carries no ready identity session, so the role proof
  // refuses before any scope check (inc 7 mandatory caller.sessionId).
  await assertDenied(server.callTool('h2a_trust', { workspace: x.foreign, reason: REASON, profile: 'codex', as: OTHER }), /live signing session/);
  const audit = await server.callTool('h2a_subcontractor_audit', { reason: REASON });
  assert.ok(audit.events.some(event => event.channel === 'cli' && event.phase === 'applied'));
  // A refusal before identity exists carries no workspace scope (as with the
  // legacy live-session refusal), so it stays out of the scoped audit but is
  // journaled: the workstation journal keeps the denied MCP attempt.
  const journal = readOperatorJournal(x.paths.audit);
  assert.ok(journal.some(event => event.channel === 'mcp' && event.phase === 'denied' && event.action === 'trust' &&
    /live signing session/.test(event.after?.error ?? '')));
});

test('issue #911: conductor presence using presence-form workspace id is verified, keeps grant scope, and enforces worktree scope', async t => {
  const stage = process.env.H2A_TEST_STATE_ROOT ?? resolve(import.meta.dirname, '../../../.tmp/subcontractor-tests');
  mkdirSync(stage, { recursive: true });
  const dir = mkdtempSync(join(stage, 'subcontractor-911-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'store');
  const home = join(dir, 'home');
  const workspace = join(dir, 'repo-w');
  const otherRepo = join(dir, 'repo-other');
  const wtInternal = join(workspace, 'tmp', 'wt-internal');
  const wtExternal = join(dir, 'wt-external');
  const rogueNested = join(workspace, 'rogue-nested');
  for (const repo of [workspace, otherRepo, rogueNested]) {
    mkdirSync(repo, { recursive: true });
    assert.equal(spawnSync('git', ['init', '--quiet', repo], { encoding: 'utf8' }).status, 0);
    fixtureCommit(repo, "init-" + repo);
  }
  assert.equal(spawnSync('git', ['-C', workspace, 'worktree', 'add', '--detach', wtInternal, 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', workspace, 'worktree', 'add', '--detach', wtExternal, 'HEAD'], { encoding: 'utf8' }).status, 0);

  mkdirSync(home, { recursive: true });
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_STATE_HOME: join(dir, 'state'), XDG_RUNTIME_DIR: join(dir, 'run'), H2A_ROOT: root, H2A_SESSION_CLASS: 'agent' };
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });

  const store = createLocalStore({ root });
  const paths = subcontractorPaths(store);
  ensureDurableDirectory(paths.dir);
  const owner = privateKey();
  const now = Date.now();
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + 86400000).toISOString();
  const wsReal = realpathSync(workspace);
  const wtInternalReal = realpathSync(wtInternal);
  const presenceIdW = resolveLocalWorkspace(workspace).id;
  const presenceIdOther = resolveLocalWorkspace(otherRepo).id;
  const presenceIdWt = resolveLocalWorkspace(wtInternal).id;
  const trustScopeW = deriveTrustWorkspaceId(machine, wsReal);

  assert.equal(presenceIdW, durableWorkspaceId(workspace));
  assert.match(presenceIdW, /^ws:[0-9a-f]{64}$/);
  assert.notEqual(presenceIdW, trustScopeW);
  assert.notEqual(presenceIdW, presenceIdOther);
  assert.notEqual(presenceIdW, presenceIdWt);

  fixtureIdentity(root, HOLDER, 'uuid-911-conductor');
  const signer = { instance: HOLDER, privateKeyPem: readFileSync(identityKeyPaths(root, HOLDER).privateKeyPath, 'utf8') };
  const sessionId = 'session-911-conductor';
  const sessionFile = join(root, 'presence', `${sessionId}.json`);
  const writeConductorPresence = (wsId) => {
    mkdirSync(join(root, 'presence'), { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({
      instance: HOLDER, name: NAME, state: 'live', sessionId, heartbeatAt: at, startedAt: at,
      pid: process.pid, startTime: observeProcess(process.pid).startTime, bootId: readBootId(),
      ...fixtureAttachment(HOLDER),
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
      workspace: { id: wsId, path: workspace, host: 'codex', label: NAME },
    }), { mode: 0o600 });
  };

  // 1) Presence carrying presence-form id for W is ACCEPTED by id check; grant scope stays deriveTrustWorkspaceId.
  writeConductorPresence(presenceIdW);
  const ctx = resolveConductorTrustContextSync(env, HOLDER, now, root, machine, false);
  assert.equal(ctx.instance, HOLDER);
  assert.equal(ctx.workspaceReal, wsReal);
  assert.equal(ctx.workspaceId, trustScopeW);
  assert.equal(ctx.conductorName, NAME);
  assert.equal(ctx.sessionId, sessionId);
  // Existing trust-conductors grant rule still applies unchanged when requireTrustGrant=true.
  assert.throws(
    () => resolveConductorTrustContextSync(env, HOLDER, now, root, machine, true),
    (err) => err?.code === 'trust-caller-not-conductor' && err.message === `instance ${HOLDER} holds no active CONDUCTOR grant for ${wsReal}`,
  );

  // Existing signed grant keyed on deriveTrustWorkspaceId works with the presence-form id.
  writeHarnessGrant(store, paths, owner, at, { identity: ctx, capability: 'folder.trust', expiresAt });
  const mainBinding = resolveLocalRepoBinding(workspace, machine);
  assert.ok(mainBinding && !mainBinding.isLinkedWorktree, 'main-root binding');
  seedVerifiedClaim(root, { type: 'claim', workspaceId: mainBinding.workspaceId, instance: HOLDER,
    sessionId, at, gitCommonDir: mainBinding.gitCommonDir });
  const trustDeps = { env, machineId: machine, now: () => now, trustPolicy: TRUST_POLICY_BASE, startLockPath: join(env.XDG_RUNTIME_DIR, 'agy.lock') };
  const callTrust = (target, profile = 'codex') =>
    runSubcontractorOperation({ store, channel: 'mcp', trustDeps, caller: () => ({ signer, sessionId }) },
      { action: 'trust', workspace: target, profile, reason: REASON });

  assert.deepEqual(await callTrust(workspace, 'codex'), { profile: 'codex', trust: 'trusted' });
  assert.deepEqual(await callTrust(workspace, 'agy'), { profile: 'agy', trust: 'trusted' });

  // 2) Linked internal worktree target goes through the unchanged registered-worktree scope check.
  assert.deepEqual(await callTrust(wtInternal, 'codex'), { profile: 'codex', trust: 'trusted' });
  assert.deepEqual(await callTrust(wtInternal, 'agy'), { profile: 'agy', trust: 'trusted' });
  assert.ok(readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8').includes(`[projects."${wtInternalReal}"]`));
  await assertDenied(callTrust(rogueNested, 'codex'), /neither .* nor a registered worktree/);
  await assertDenied(callTrust(wtExternal, 'codex'), /outside/);

  // 3) Presence whose id belongs to another workspace (or worktree or mismatched uuid) is REFUSED.
  for (const wrongId of [presenceIdOther, presenceIdWt, trustScopeW]) {
    writeConductorPresence(wrongId);
    assert.throws(
      () => resolveConductorTrustContextSync(env, HOLDER, now, root, machine, false),
      (err) => err?.code === 'trust-caller-not-conductor' &&
        err.message === `conductor workspace id mismatch for ${HOLDER} (presence ${wrongId} !== derived ${presenceIdW})`,
    );
    const denied = await callTrust(workspace, 'codex');
    // The MCP trust verb proves the role first (inc 7), so a presence carrying
    // another workspace id is refused as not-main-root before the legacy path.
    assert.match(denied.error, /^trust-not-main-root: presence is not at the repository main root /);
    assert.ok(denied.error.includes(`repoMainRoot=${wsReal}`));
  }

  // 4) Fail closed if derivation fails (missing machine id, unresolvable workspace path, or durable id without git history).
  writeConductorPresence(presenceIdW);
  assert.throws(
    () => resolveConductorTrustContextSync(env, HOLDER, now, root, null, false),
    (err) => err?.code === 'trust-caller-not-conductor' && err.message.includes('machine identity is unavailable'),
  );
  const emptyRepo = join(dir, 'empty-repo');
  assert.equal(spawnSync('git', ['init', '--quiet', emptyRepo], { encoding: 'utf8' }).status, 0);
  const emptyRepoReal = realpathSync(emptyRepo);
  writeFileSync(sessionFile, JSON.stringify({
    instance: HOLDER, name: NAME, state: 'live', sessionId, heartbeatAt: at, startedAt: at,
    interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
    workspace: { id: presenceIdW, path: emptyRepo, host: 'codex', label: NAME },
  }), { mode: 0o600 });
  assert.throws(
    () => resolveConductorTrustContextSync(env, HOLDER, now, root, machine, false),
    (err) => err?.code === 'trust-caller-not-conductor' &&
      err.message === `conductor workspace id mismatch for ${HOLDER} (presence ${presenceIdW} !== derived ${deriveTrustWorkspaceId(machine, emptyRepoReal)})`,
  );
});

test('issue #911 review fixes: fail closed on git failure/damaged .git and scrub env/GIT_*', async t => {
  const stage = process.env.H2A_TEST_STATE_ROOT ?? resolve(import.meta.dirname, '../../../.tmp/subcontractor-tests');
  mkdirSync(stage, { recursive: true });
  const dir = mkdtempSync(join(stage, 'subcontractor-911b-'));
  const plainDir = mkdtempSync(join(tmpdir(), 'h2a-911b-nongit-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(plainDir, { recursive: true, force: true });
  });
  const root = join(dir, 'store');
  const home = join(dir, 'home');
  const repoA = join(dir, 'repo-a');
  const repoB = join(dir, 'repo-b');
  const damagedHeadRepo = join(dir, 'damaged-head');
  const damagedGitFileRepo = join(dir, 'damaged-gitfile');
  const damagedObjectsRepo = join(dir, 'damaged-objects');
  const emptyBin = join(dir, 'empty-bin');
  const failingBin = join(dir, 'failing-bin');
  const unexecBin = join(dir, 'unexec-bin');
  const signalBin = join(dir, 'signal-bin');
  for (const d of [home, emptyBin, failingBin, unexecBin, signalBin, damagedGitFileRepo]) mkdirSync(d, { recursive: true });
  writeFileSync(join(failingBin, 'git'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
  writeFileSync(join(unexecBin, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  chmodSync(join(unexecBin, 'git'), 0o600);
  writeFileSync(join(signalBin, 'git'), '#!/bin/sh\nkill -TERM $$\n', { mode: 0o700 });

  for (const repo of [repoA, repoB, damagedHeadRepo, damagedObjectsRepo]) {
    mkdirSync(repo, { recursive: true });
    assert.equal(spawnSync('git', ['init', '--quiet', repo], { encoding: 'utf8' }).status, 0);
    fixtureCommit(repo, "init-" + repo);
  }
  writeFileSync(join(damagedHeadRepo, '.git', 'HEAD'), 'corrupt-head\n');
  writeFileSync(join(damagedGitFileRepo, '.git'), `gitdir: ${join(dir, 'missing-gitdir')}\n`);
  for (const entry of readdirSync(join(damagedObjectsRepo, '.git', 'objects'))) {
    if (entry !== 'info' && entry !== 'pack') {
      rmSync(join(damagedObjectsRepo, '.git', 'objects', entry), { recursive: true, force: true });
    }
  }

  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_STATE_HOME: join(dir, 'state'), XDG_RUNTIME_DIR: join(dir, 'run'), H2A_ROOT: root, H2A_SESSION_CLASS: 'agent' };
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });

  const store = createLocalStore({ root });
  const paths = subcontractorPaths(store);
  ensureDurableDirectory(paths.dir);
  const owner = privateKey();
  const ownerFile = join(dir, 'owner.pem');
  writeFileSync(ownerFile, owner, { mode: 0o600 });
  const now = Date.now();
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + 86400000).toISOString();
  const repoAReal = realpathSync(repoA);
  const repoBReal = realpathSync(repoB);
  const idA = durableWorkspaceId(repoAReal);
  const idB = durableWorkspaceId(repoBReal);
  const uuidA = deriveTrustWorkspaceId(machine, repoAReal);
  assert.match(idA ?? '', /^ws:[0-9a-f]{64}$/);
  assert.match(idB ?? '', /^ws:[0-9a-f]{64}$/);
  assert.notEqual(idA, idB);

  fixtureIdentity(root, HOLDER, 'uuid-911b-conductor');
  const signer = { instance: HOLDER, privateKeyPem: readFileSync(identityKeyPaths(root, HOLDER).privateKeyPath, 'utf8') };
  const sessionId = 'session-911b-conductor';
  const sessionFile = join(root, 'presence', `${sessionId}.json`);
  const writePresenceRecord = (wsPath, wsId) => {
    mkdirSync(join(root, 'presence'), { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({
      instance: HOLDER, name: NAME, state: 'live', sessionId, heartbeatAt: at, startedAt: at,
      pid: process.pid, startTime: observeProcess(process.pid).startTime, bootId: readBootId(),
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
      workspace: { id: wsId, path: wsPath, host: 'codex', label: NAME },
    }), { mode: 0o600 });
  };

  // Seed a valid audit.workstation grant while git works so we can verify the bypass path fails closed.
  writePresenceRecord(repoA, idA);
  const validCtx = resolveConductorTrustContextSync(env, HOLDER, now, root, machine, false);
  writeHarnessGrant(store, paths, owner, at, { identity: validCtx, capability: 'audit.workstation', expiresAt });

  // Finding 1: missing git (env.PATH without git), failing git, unexecutable git, signaled git
  // must FAIL CLOSED even when presence carries the legacy UUID form.
  writePresenceRecord(repoA, uuidA);
  const restrictedPaths = process.platform === 'win32' ? [emptyBin, ''] : [emptyBin, '', failingBin, unexecBin, signalBin];
  for (const restrictedPath of restrictedPaths) {
    const restrictedEnv = { ...env, PATH: restrictedPath };
    assert.throws(
      () => resolveConductorTrustContextSync(restrictedEnv, HOLDER, now, root, machine, false),
      (err) => err?.code === 'trust-caller-not-conductor' && /cannot verify conductor workspace id/.test(err.message),
    );
  }
  // Callers that skip checkConductorTargetScopeSync (audit.workstation and owner `subcontractor grant`)
  // must also fail closed when env.PATH lacks git and presence carries the UUID fallback id.
  const noGitEnv = { ...env, PATH: emptyBin };
  await assertDenied(
    runSubcontractorOperation(
      { store, channel: 'mcp', trustDeps: { env: noGitEnv, machineId: machine, now: () => now, startLockPath: join(env.XDG_RUNTIME_DIR, 'agy.lock') },
        caller: () => ({ signer, sessionId }) },
      { action: 'audit.workstation', reason: REASON },
    ),
    /cannot verify conductor workspace id/,
  );
  let grantOut = '';
  let grantErr = '';
  const grantCode = await runCli(
    ['subcontractor', 'grant', '--as', HOLDER, '--capability', 'folder.trust', '--expires', expiresAt, '--owner-key', ownerFile, '--root', root, '--reason', REASON],
    { cwd: () => repoA, stdout: { write: s => { grantOut += s; } }, stderr: { write: s => { grantErr += s; } } },
    { env: { ...noGitEnv, H2A_SESSION_CLASS: undefined }, subcontractorMachineId: machine, ttys: { stdin: true, stdout: true } },
  );
  assert.equal(grantCode, 1, grantOut || grantErr);
  assert.match(grantErr, /cannot verify conductor workspace id/);

  // Finding 1: damaged .git (corrupt HEAD, broken gitdir file, corrupt objects) must FAIL CLOSED,
  // never falling back to the legacy UUID id.
  for (const damagedRepo of [damagedHeadRepo, damagedGitFileRepo, damagedObjectsRepo]) {
    const damagedReal = realpathSync(damagedRepo);
    writePresenceRecord(damagedRepo, deriveTrustWorkspaceId(machine, damagedReal));
    assert.throws(
      () => resolveConductorTrustContextSync(env, HOLDER, now, root, machine, false),
      (err) => err?.code === 'trust-caller-not-conductor' && /cannot verify conductor workspace id/.test(err.message),
    );
  }

  // Finding 1: genuinely non-git directory may use the legacy path id in resolveConductorTrustContextSync
  // when git is available, while checkConductorTargetScopeSync refuses non-git targets; if git is absent
  // in env.PATH, even a non-git directory fails closed.
  const plainReal = realpathSync(plainDir);
  const plainUuid = deriveTrustWorkspaceId(machine, plainReal);
  writePresenceRecord(plainDir, plainUuid);
  const plainCtx = resolveConductorTrustContextSync(env, HOLDER, now, root, machine, false);
  assert.equal(plainCtx.workspaceReal, plainReal);
  assert.equal(plainCtx.workspaceId, plainUuid);
  writeHarnessGrant(store, paths, owner, at, { identity: plainCtx, capability: 'folder.trust', expiresAt });
  // The MCP trust verb refuses earlier than the scope check (inc 7): a
  // non-git presence workspace carries no repo binding and is not a main root.
  await assertDenied(
    runSubcontractorOperation(
      { store, channel: 'mcp', trustDeps: { env, machineId: machine, now: () => now, startLockPath: join(env.XDG_RUNTIME_DIR, 'agy.lock') },
        caller: () => ({ signer, sessionId }) },
      { action: 'trust', workspace: plainDir, profile: 'codex', reason: REASON },
    ),
    /trust-not-main-root: presence workspace is not a bound git repository/,
  );
  assert.throws(
    () => resolveConductorTrustContextSync(noGitEnv, HOLDER, now, root, machine, false),
    (err) => err?.code === 'trust-caller-not-conductor' && /cannot verify conductor workspace id/.test(err.message),
  );
  if (process.platform !== 'win32') {
    const mountBoundaryBin = join(dir, 'mount-boundary-bin');
    mkdirSync(mountBoundaryBin, { recursive: true });
    writeFileSync(
      join(mountBoundaryBin, 'git'),
      '#!/bin/sh\necho "fatal: not a git repository (or any parent up to mount point /run/h2a-test)" >&2\necho "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set)." >&2\nexit 128\n',
      { mode: 0o700 },
    );
    const mountCtx = resolveConductorTrustContextSync({ ...env, PATH: mountBoundaryBin }, HOLDER, now, root, machine, false);
    assert.equal(mountCtx.workspaceReal, plainReal);
    assert.equal(mountCtx.workspaceId, plainUuid);
  }
});

test('issue #911 review fix 2: GIT_DIR and GIT_WORK_TREE in process.env or env do not alter derived workspace id', async t => {
  const stage = process.env.H2A_TEST_STATE_ROOT ?? resolve(import.meta.dirname, '../../../.tmp/subcontractor-tests');
  mkdirSync(stage, { recursive: true });
  const dir = mkdtempSync(join(stage, 'subcontractor-911b-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'store');
  const home = join(dir, 'home');
  const repoA = join(dir, 'repo-a');
  const repoB = join(dir, 'repo-b');
  mkdirSync(home, { recursive: true });
  for (const repo of [repoA, repoB]) {
    mkdirSync(repo, { recursive: true });
    assert.equal(spawnSync('git', ['init', '--quiet', repo], { encoding: 'utf8' }).status, 0);
    fixtureCommit(repo, "init-" + repo);
  }
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_STATE_HOME: join(dir, 'state'), XDG_RUNTIME_DIR: join(dir, 'run'), H2A_ROOT: root, H2A_SESSION_CLASS: 'agent' };
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const now = Date.now();
  const at = new Date(now).toISOString();
  const repoAReal = realpathSync(repoA);
  const repoBReal = realpathSync(repoB);
  const idA = durableWorkspaceId(repoAReal);
  const idB = durableWorkspaceId(repoBReal);
  assert.notEqual(idA, idB);

  const sessionId = 'session-911b-env';
  const sessionFile = join(root, 'presence', `${sessionId}.json`);
  const writePresenceRecord = (wsPath, wsId) => {
    mkdirSync(join(root, 'presence'), { recursive: true });
    writeFileSync(sessionFile, JSON.stringify({
      instance: HOLDER, name: NAME, state: 'live', sessionId, heartbeatAt: at, startedAt: at,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
      workspace: { id: wsId, path: wsPath, host: 'codex', label: NAME },
    }), { mode: 0o600 });
  };

  const prevGitDir = process.env.GIT_DIR;
  const prevGitWorkTree = process.env.GIT_WORK_TREE;
  try {
    process.env.GIT_DIR = join(repoAReal, '.git');
    process.env.GIT_WORK_TREE = repoAReal;
    const poisonedEnv = { ...env, GIT_DIR: join(repoAReal, '.git'), GIT_WORK_TREE: repoAReal };
    for (const testEnv of [env, poisonedEnv]) {
      writePresenceRecord(repoB, idA);
      assert.throws(
        () => resolveConductorTrustContextSync(testEnv, HOLDER, now, root, machine, false),
        (err) => err?.code === 'trust-caller-not-conductor' &&
          err.message === `conductor workspace id mismatch for ${HOLDER} (presence ${idA} !== derived ${idB})`,
      );
      writePresenceRecord(repoB, idB);
      const ctxB = resolveConductorTrustContextSync(testEnv, HOLDER, now, root, machine, false);
      assert.equal(ctxB.workspaceReal, repoBReal);
    }
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = prevGitWorkTree;
  }
});
