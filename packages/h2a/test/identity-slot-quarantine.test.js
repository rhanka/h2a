// Crash-orphaned identity binding slots: canonical lineId, per-key isolation in
// the fence repair, retryable registry contention, and the operator-only
// `doctor --identity-quarantine` (dry-run by default, --apply moves, never deletes).
// Every case runs on a throwaway root with synthetic identities.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createLocalStore, reclaimOrMint, findBinding, runCli } from '../dist/index.js';
import { verifyCanonical } from '../dist/signature.js';
import { bindingKeyHash, bindingLineId, prepareBindingSlots } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/binding-commit';
import { resolveLiveIdentity, resolveLiveIdentityAsync } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live';
import { BindingCommitIntegrityError, BindingFenceStaleError, preparePossession } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/possession';
import { inspectIdentitySlots } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/quarantine';
import { fixtureIdentity, proofDeps } from './helpers/identity-proof-fixture.mjs';
import { createIdentityController } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/identity-state';
import { createMcpServer } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const EPOCH = 'abcdef0123456789abcdef0123456789';

function setup(label) {
  const dir = fs.mkdtempSync(join(tmpdir(), `idslot-${label}-`));
  const root = join(dir, 'store');
  const id = join(root, 'identity');
  fs.mkdirSync(id, { recursive: true });
  return { dir, root, id, commits: join(id, 'commits'), journal: join(id, 'bindings.jsonl') };
}
const clean = (x) => fs.rmSync(x.dir, { recursive: true, force: true });

function row(host, providerSessionId, instance, agentUuid) {
  return { host, providerSessionId, workspaceId: 'ws-fixture', instance, agentUuid, at: '2026-01-02T03:04:05.000Z' };
}

/** Writes a slot exactly as commitBinding does, with a real possession receipt. */
function writeSlot(x, r, pred = 'genesis') {
  fixtureIdentity(x.root, r.instance, r.agentUuid);
  const line = JSON.stringify(r) + '\n';
  const kh = bindingKeyHash(r.host, r.providerSessionId);
  const proof = preparePossession(x.root, r.instance);
  assert.ok(proof, 'fixture identity must be provable');
  const slot = { version: 1, kh, pred, fenceEpoch: EPOCH, line, lineId: bindingLineId(line), proof };
  fs.mkdirSync(x.commits, { recursive: true });
  const name = `${kh}.${pred}.json`;
  fs.writeFileSync(join(x.commits, name), JSON.stringify(slot), { mode: 0o600 });
  return { name, line, kh, lineId: slot.lineId };
}

/** A reboot/restore that rewrites a key file: same bytes, new inode. */
function rewriteKeyInode(x, instance) {
  const file = join(x.root, 'keys', `${instance.replace(/[:/]/g, '-')}.key.pem`);
  const before = fs.statSync(file).ino;
  const copy = `${file}.copy`;
  fs.copyFileSync(file, copy);
  fs.renameSync(copy, file);
  assert.notEqual(fs.statSync(file).ino, before);
}

function cli(args, options = {}) {
  let stdout = ''; let stderr = '';
  const code = runCli(args, { stdout: { write: (c) => void (stdout += c) }, stderr: { write: (c) => void (stderr += c) }, cwd: () => process.cwd() }, options);
  return { code, stdout, stderr };
}
const owner = { env: {}, ttys: { stdin: true, stdout: true } };
const unrelatedKey = { host: 'claude', providerSessionId: 'unrelated-session', workspaceId: 'ws-fixture' };
const unrelatedDeps = (x) => proofDeps(x.root, { verifyProof: () => false, mint: () => ({ instance: 'claude:unrelated:fixture00001', agentUuid: 'uuid-unrelated' }), now: () => Date.now() });

const readers = (env = {}) => ({
  env: name => env[name],
  codexThreadForCwd: () => undefined,
  geminiSessionForCwd: () => undefined,
  agyConversationForCwd: () => undefined
});

test('possession preparation retries a torn registry snapshot and rejects a stable one', t => {
  const x = setup('torn-registry');
  try {
    const instance = 'claude:torn:fixture00001';
    fixtureIdentity(x.root, instance, 'uuid-torn');
    const file = join(x.root, 'registry', 'instances.jsonl');
    const complete = fs.readFileSync(file);
    fs.truncateSync(file, complete.length - 1);
    assert.throws(() => preparePossession(x.root, instance), BindingCommitIntegrityError);

    const readFileSync = fs.readFileSync;
    let snapshotTaken = false;
    t.mock.method(fs, 'readFileSync', (path, ...args) => {
      const snapshot = readFileSync(path, ...args);
      if (path === file && !snapshotTaken) {
        snapshotTaken = true;
        fs.appendFileSync(file, '\n');
      }
      return snapshot;
    });
    syncBuiltinESMExports();
    assert.throws(() => preparePossession(x.root, instance), BindingFenceStaleError);
    assert.equal(preparePossession(x.root, instance)?.instance, instance);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); clean(x); }
});

test('direct Vibe without a provider session mints an unbound identity on each connection', async () => {
  const x = setup('vibe-unbound');
  try {
    const request = { root: x.root, cwd: x.dir, host: 'vibe', readers: readers() };
    const first = await resolveLiveIdentityAsync(request);
    const fallback = { host: 'vibe', providerSessionId: `fallback:vibe:${first.workspace.id}`, workspaceId: first.workspace.id };
    assert.equal(findBinding(x.root, fallback), undefined);
    const second = resolveLiveIdentity(request);
    assert.equal(second.action, 'mint');
    assert.notEqual(first.instance, second.instance);
    assert.ok(fs.existsSync(first.privateKeyPath));
    assert.ok(fs.existsSync(second.privateKeyPath));
    assert.equal(fs.existsSync(x.journal), false);
    assert.equal(fs.existsSync(x.commits), false);
  } finally { clean(x); }
});

test('a managed Vibe launch can reclaim its binding, but a resume with a fallback id cannot', async () => {
  const x = setup('vibe-launch');
  try {
    const env = { H2A_NATIVE_PRESENCE_NAME: 'fixture', H2A_NATIVE_PTY_SESSION: 'h2a-fixture' };
    const request = binding => ({ root: x.root, cwd: x.dir, host: 'vibe',
      readers: readers({ ...env, H2A_NATIVE_PRESENCE_BINDING: binding }) });
    const launch = request('vibe:00000000-0000-4000-8000-000000000001');
    const first = await resolveLiveIdentityAsync(launch);
    const resumed = await resolveLiveIdentityAsync({ ...launch, reclaimOnly: true, expectedInstance: first.instance });
    assert.equal(resumed.action, 'reclaim');
    assert.equal(resumed.instance, first.instance);

    const fallback = request('vibe:resume:fallback:vibe:ws:fixture');
    await assert.rejects(resolveLiveIdentityAsync({ ...fallback, reclaimOnly: true }), /resume requires the existing conversation binding/);
    const unbound = await resolveLiveIdentityAsync(fallback);
    assert.equal(unbound.providerSessionId, undefined);
    assert.notEqual(unbound.instance, first.instance);
    assert.equal(fs.readFileSync(x.journal, 'utf8').trim().split('\n').length, 1);
  } finally { clean(x); }
});

test('Claude can bind with a redundant Vibe genesis slot whose proof source fails on re-read', async t => {
  const x = setup('vibe-redundant');
  try {
    const vibe = row('vibe', 'fallback:vibe:ws:fixture', 'vibe:old:fixture00007', 'uuid-vibe');
    const slot = writeSlot(x, vibe);
    fs.writeFileSync(x.journal, slot.line);
    assert.equal(inspectIdentitySlots(x.root).findings[0].verdict, 'REDUNDANT');

    const readFileSync = fs.readFileSync;
    const proofFile = join(x.root, 'keys', 'vibe-old-fixture00007.key.pem');
    t.mock.method(fs, 'readFileSync', (path, ...args) => {
      if (path === proofFile) throw Object.assign(new Error('fixture proof source became unreadable'), { code: 'EACCES' });
      return readFileSync(path, ...args);
    });
    syncBuiltinESMExports();
    const claude = await resolveLiveIdentityAsync({ root: x.root, cwd: x.dir, host: 'claude',
      readers: readers({ CLAUDE_CODE_SESSION_ID: unrelatedKey.providerSessionId }) });
    assert.equal(findBinding(x.root, unrelatedKey).instance, claude.instance);
    assert.deepEqual(fs.readdirSync(x.commits), [slot.name]);

    rewriteKeyInode(x, vibe.instance);
    const journal = fs.readFileSync(x.journal, 'utf8');
    const applied = cli(['doctor', '--identity-quarantine', '--apply', '--root', x.root], owner);
    assert.equal(applied.code, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).moved, [{ name: slot.name, verdict: 'REDUNDANT', explicit: false }]);
    assert.equal(fs.readFileSync(x.journal, 'utf8'), journal);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); clean(x); }
});

test('a pending slot whose proof changes after preparation blocks only its own key', async t => {
  const x = setup('proof-changed');
  try {
    const gemini = row('gemini', 'fixture-gemini-thread', 'gemini:old:fixture00008', 'uuid-gemini');
    const slot = writeSlot(x, gemini);
    const linkSync = fs.linkSync;
    let changed = false;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (!changed && to === join(x.id, '.lock')) {
        changed = true;
        rewriteKeyInode(x, gemini.instance);
      }
      return linkSync(from, to);
    });
    syncBuiltinESMExports();
    const claude = await resolveLiveIdentityAsync({ root: x.root, cwd: x.dir, host: 'claude',
      readers: readers({ CLAUDE_CODE_SESSION_ID: unrelatedKey.providerSessionId }) });
    assert.equal(changed, true, 'proof changed between preparation and fence publication');
    assert.equal(findBinding(x.root, unrelatedKey).instance, claude.instance);
    assert.equal(findBinding(x.root, gemini), undefined);
    assert.deepEqual(fs.readdirSync(x.commits), [slot.name]);
    assert.throws(() => reclaimOrMint(x.root, gemini, unrelatedDeps(x)),
      /binding commit integrity: .*possession proof.*quarantine/i);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); clean(x); }
});

test('quarantine reports an uncommitted legacy fallback without replaying it or moving it by default', () => {
  const x = setup('vibe-pending');
  try {
    const slot = writeSlot(x, row('vibe', 'fallback:vibe:ws:fixture', 'vibe:pending:fixture00009', 'uuid-vibe'));
    const dry = cli(['doctor', '--identity-quarantine', '--root', x.root]);
    const finding = JSON.parse(dry.stdout).findings[0];
    assert.equal(finding.verdict, 'UNBOUND-FALLBACK');
    assert.equal(finding.receipt.valid, true);
    assert.match(finding.detail, /fallback id cannot bind a conversation/);
    const applied = cli(['doctor', '--identity-quarantine', '--apply', '--root', x.root], owner);
    assert.equal(applied.code, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).retained, [{ name: slot.name, verdict: 'UNBOUND-FALLBACK' }]);
    assert.equal(fs.existsSync(x.journal), false);
    assert.deepEqual(fs.readdirSync(x.commits), [slot.name]);
  } finally { clean(x); }
});

test('a repaired journal tail cannot certify a fallback slot or a slot with a stale receipt', () => {
  for (const [host, session, verdict] of [
    ['vibe', 'fallback:vibe:ws:fixture', 'UNBOUND-FALLBACK'],
    ['claude', 'fixture-tail', 'INVALID-RECEIPT']
  ]) {
    const x = setup('unterminated-slot');
    try {
      const binding = row(host, session, `${host}:tail:fixture00001`, 'uuid-tail');
      const slot = writeSlot(x, binding);
      if (host === 'claude') rewriteKeyInode(x, binding.instance);
      fs.writeFileSync(x.journal, slot.line.slice(0, -1));
      for (let i = 0; i < 2; i++) {
        const result = cli(['doctor', '--identity-quarantine', '--apply', '--root', x.root], owner);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout).retained, [{ name: slot.name, verdict }]);
        assert.equal(inspectIdentitySlots(x.root).findings[0].verdict, verdict);
        assert.deepEqual(fs.readdirSync(x.commits), [slot.name]);
        assert.equal(findBinding(x.root, binding), undefined);
        assert.equal(fs.readFileSync(x.journal, 'utf8'), slot.line);
      }
    } finally { clean(x); }
  }
});

test('quarantine never replays a superseded slot and moves it only when explicitly named', () => {
  for (const useGenesis of [true, false]) {
    const x = setup('superseded-slot');
    try {
      const old = row('claude', 'fixture-thread', 'claude:old:fixture00001', 'uuid-old');
      const prior = JSON.stringify({ ...old, instance: 'claude:prior:fixture00002' }) + '\n';
      const latest = { ...old, instance: 'claude:current:fixture00003', agentUuid: 'uuid-current' };
      fixtureIdentity(x.root, latest.instance, latest.agentUuid);
      const journal = prior + JSON.stringify(latest) + '\n';
      fs.writeFileSync(x.journal, journal);
      const slot = writeSlot(x, old, useGenesis ? 'genesis' : bindingLineId(prior));
      assert.equal(inspectIdentitySlots(x.root).findings[0].verdict, 'SUPERSEDED');
      const args = ['doctor', '--identity-quarantine', '--apply', '--root', x.root];
      const implicit = cli(args, owner);
      assert.equal(implicit.code, 0, implicit.stderr);
      assert.deepEqual(JSON.parse(implicit.stdout).retained, [{ name: slot.name, verdict: 'SUPERSEDED' }]);
      const reclaimed = reclaimOrMint(x.root, latest, { ...unrelatedDeps(x), verifyProof: () => true });
      assert.equal(reclaimed.instance, latest.instance);
      const explicit = cli([...args, '--include-slot', slot.name], owner);
      assert.equal(explicit.code, 0, explicit.stderr);
      assert.deepEqual(JSON.parse(explicit.stdout).moved, [{ name: slot.name, verdict: 'SUPERSEDED', explicit: true }]);
      assert.equal(fs.readFileSync(x.journal, 'utf8'), journal);
    } finally { clean(x); }
  }
});

test('a concurrent Vibe registration retries an in-flight Claude slot without reminting', async t => {
  const x = setup('slot-registry-growth');
  try {
    const claude = row('claude', 'fixture-concurrent-thread', 'claude:pending:fixture00001', 'uuid-claude');
    const slot = writeSlot(x, claude);
    const linkSync = fs.linkSync;
    let registrations = 0;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === join(x.id, '.lock') && registrations === 0) {
        registrations++;
        fixtureIdentity(x.root, 'vibe:concurrent:fixture00002', 'uuid-vibe');
      }
      return linkSync(from, to);
    });
    syncBuiltinESMExports();
    const resumed = await resolveLiveIdentityAsync({ root: x.root, cwd: x.dir, host: 'claude',
      readers: readers({ CLAUDE_CODE_SESSION_ID: claude.providerSessionId }) });
    assert.equal(registrations, 1);
    assert.equal(resumed.instance, claude.instance);
    assert.equal(fs.readFileSync(x.journal, 'utf8'), slot.line);
    assert.equal(fs.existsSync(join(x.id, '.lock')), false);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); clean(x); }
});

const swarm = 'claude:swarm:fixture00001';
const keyFile = (x, instance, suffix) => join(x.root, 'keys', `${instance.replace(/[:/]/g, '-')}.${suffix}.pem`);
function operatorFixture() {
  const x = setup('quarantine-operator');
  const actor = fixtureIdentity(x.root, swarm, '00000000-0000-4000-8000-000000000001');
  const ownerKey = join(x.dir, 'owner.pem');
  const { privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(ownerKey, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const ownerArgs = ['doctor', '--identity-quarantine', '--root', x.root, '--owner-signing-key', ownerKey];
  const grantArgs = [...ownerArgs, '--grant-operator', actor.instance, '--grant-until', new Date(Date.now() + 86_400_000).toISOString()];
  const grant = () => {
    const result = cli(grantArgs, owner);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const signer = { instance: actor.instance, privateKeyPem: fs.readFileSync(keyFile(x, actor.instance, 'key'), 'utf8') };
  const sessionId = 'sess:quarantine-operator';
  let liveSigner = signer;
  const server = createMcpServer({
    root: x.root, storeInitialize: false,
    identity: { status: () => ({ state: 'identity_ready', attemptId: 'fixture-generation', instance: actor.instance, sessionId, signingAvailable: true }) },
    getSendContext: () => liveSigner
  });
  server.sessions.open({ instance: actor.instance, sessionId });
  const call = args => server.callTool('h2a_identity_quarantine', args);
  return { x, server, actor, call, signer, grant, grantArgs, ownerArgs, sessionId, setSigner: value => { liveSigner = value; },
    audit: join(x.id, 'commits.quarantine', 'audit.jsonl') };
}

function redundantFixture(x) {
  const slot = writeSlot(x, row('claude', 'fixture-redundant', 'claude:old:fixture00001', 'uuid-old'));
  fs.writeFileSync(x.journal, slot.line);
  return slot;
}

test('MCP apply is refused without a grant and the CLI remains guarded in an agent', async () => {
  const f = operatorFixture();
  try {
    const slot = redundantFixture(f.x);
    assert.ok(f.server.listTools().some(tool => tool.name === 'h2a_identity_quarantine'));
    const preview = await f.call({});
    assert.equal(preview.mode, 'dry-run');
    assert.equal(preview.findings[0].name, slot.name);
    assert.match((await f.call({ apply: true })).error, /requires an explicit owner-issued identity.quarantine grant/);
    const agent = { ...owner, env: { H2A_NATIVE_TERMINAL: '1' } };
    assert.match(cli(f.grantArgs, agent).stderr, /owner's interactive terminal.*H2A_NATIVE_TERMINAL/);
    f.grant();
    assert.match(cli(['doctor', '--identity-quarantine', '--apply', '--root', f.x.root], agent).stderr, /refused \(H2A_NATIVE_TERMINAL\)/);
    assert.deepEqual(fs.readdirSync(f.x.commits), [slot.name]);
    assert.equal(fs.existsSync(f.audit), false);
  } finally { clean(f.x); }
});

test('MCP apply accepts an owner grant for the bound signer and an explicitly selected poisoned slot', async () => {
  const f = operatorFixture();
  try {
    const slot = redundantFixture(f.x);
    const poisoned = `${'d'.repeat(32)}.genesis.json`;
    fs.writeFileSync(join(f.x.commits, poisoned), '{"incomplete');
    f.grant();
    const result = await f.call({ apply: true, slots: [slot.name, poisoned] });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.moved.map(move => move.verdict), ['REDUNDANT', 'INVALID-SLOT']);
    assert.equal(fs.readFileSync(join(result.quarantineDir, poisoned), 'utf8'), '{"incomplete');
  } finally { clean(f.x); }
});

test('MCP apply persists a verifiable audit with the caller, slot, time and before and after hashes', async () => {
  const f = operatorFixture();
  try {
    const slot = redundantFixture(f.x);
    const before = sha(fs.readFileSync(join(f.x.commits, slot.name)));
    const grant = f.grant();
    const result = await f.call({ apply: true });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.auditFile, f.audit);
    const [planned, completed] = fs.readFileSync(f.audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(planned.outcome, 'authorized');
    assert.equal(completed.outcome, 'completed');
    assert.equal(completed.operator, swarm);
    assert.ok(Number.isFinite(Date.parse(completed.at)));
    assert.equal(completed.admission.operation.grantId, grant.id);
    assert.equal(completed.admission.operation.sessionId, f.sessionId);
    assert.equal(planned.admission.operation.id, completed.admission.operation.id);
    assert.deepEqual(completed.hashes, [{ name: slot.name, beforeSha256: before, afterSha256: before }]);
    const { signature, ...record } = completed;
    assert.equal(verifyCanonical(record, signature, fs.readFileSync(keyFile(f.x, swarm, 'pub'), 'utf8')), true);
  } finally { clean(f.x); }
});

test('MCP apply moves rather than replacing or deleting the selected slot', async () => {
  const f = operatorFixture();
  try {
    const slot = redundantFixture(f.x);
    const path = join(f.x.commits, slot.name);
    const before = fs.readFileSync(path);
    const original = fs.statSync(path);
    const journal = fs.readFileSync(f.x.journal);
    f.grant();
    const result = await f.call({ apply: true });
    assert.equal(result.ok, true, result.error);
    const destination = join(result.quarantineDir, slot.name);
    assert.equal(fs.existsSync(path), false);
    assert.equal(fs.statSync(destination).ino, original.ino);
    assert.deepEqual(fs.readFileSync(destination), before);
    assert.deepEqual(fs.readFileSync(f.x.journal), journal);
  } finally { clean(f.x); }
});

test('MCP apply refuses a pending slot even when explicitly selected', async () => {
  const f = operatorFixture();
  try {
    const slot = writeSlot(f.x, row('claude', 'fixture-pending', 'claude:pending:fixture00003', 'uuid-pending'));
    f.grant();
    const result = await f.call({ apply: true, slots: [slot.name] });
    assert.match(result.error, /Only redundant or poisoned slots.*PENDING/);
    assert.equal(fs.existsSync(f.x.journal), false, 'a pending slot was not replayed to make it eligible');
    assert.deepEqual(fs.readdirSync(f.x.commits), [slot.name]);
    assert.equal(fs.existsSync(f.audit), false);
  } finally { clean(f.x); }
});

test('quarantine preserves stale lock archives on refusal and on apply', async () => {
  const f = operatorFixture();
  try {
    const pending = writeSlot(f.x, row('claude', 'fixture-pending', 'claude:pending:fixture00003', 'uuid-pending'));
    const redundant = redundantFixture(f.x);
    const archive = join(f.x.id, '.lock.stale-fixture');
    const bytes = JSON.stringify({ pid: 2_147_483_647 });
    const old = new Date('2000-01-01T00:00:00.000Z');
    fs.writeFileSync(archive, bytes);
    fs.utimesSync(archive, old, old);
    const original = fs.statSync(archive);
    const checkArchive = () => {
      assert.equal(fs.existsSync(archive), true, 'quarantine retained the stale lock archive');
      assert.equal(fs.statSync(archive).ino, original.ino);
      assert.equal(fs.readFileSync(archive, 'utf8'), bytes);
    };
    f.grant();
    assert.equal((await f.call({ slots: [pending.name] })).mode, 'dry-run');
    checkArchive();
    assert.match((await f.call({ apply: true, slots: [pending.name] })).error, /Only redundant or poisoned slots.*PENDING/);
    checkArchive();
    assert.equal(fs.existsSync(f.audit), false);
    const applied = await f.call({ apply: true, slots: [redundant.name] });
    assert.equal(applied.ok, true, applied.error);
    checkArchive();
    const terminal = cli(['doctor', '--identity-quarantine', '--apply', '--include-slot', pending.name, '--root', f.x.root], owner);
    assert.equal(terminal.code, 0, terminal.stderr);
    checkArchive();
  } finally { clean(f.x); }
});

test('MCP apply audits a verified partial move and resumes the same selection in the same process', async (t) => {
  const f = operatorFixture();
  try {
    const first = redundantFixture(f.x);
    const second = writeSlot(f.x, row('claude', 'fixture-second', 'claude:second:fixture00002', 'uuid-second'));
    fs.appendFileSync(f.x.journal, second.line);
    const names = [first.name, second.name].sort();
    const sources = names.map(name => join(f.x.commits, name));
    const original = sources.map(path => ({ ino: fs.statSync(path).ino, bytes: fs.readFileSync(path) }));
    const publicKey = fs.readFileSync(keyFile(f.x, swarm, 'pub'), 'utf8');
    const records = () => fs.readFileSync(f.audit, 'utf8').trim().split('\n').map(JSON.parse);
    const apply = () => f.call({ apply: true, slots: names });
    f.grant();
    const renameSync = fs.renameSync;
    const renames = [];
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (sources.includes(from)) {
        renames.push(from);
        if (renames.length === 2) throw Object.assign(new Error('fixture rename failed'), { code: 'EIO' });
      }
      return renameSync(from, to);
    });
    syncBuiltinESMExports();
    assert.match((await apply()).error, /EIO/);
    const [planned, partial] = records();
    assert.equal(planned.outcome, 'authorized');
    assert.equal(partial?.outcome, 'partial');
    assert.equal(partial.admission.operation.id, planned.admission.operation.id);
    assert.deepEqual(partial.moved.map(move => move.name), [names[0]]);
    assert.deepEqual(partial.hashes, [{ name: names[0], beforeSha256: sha(original[0].bytes), afterSha256: sha(original[0].bytes) }]);
    const { signature, ...record } = partial;
    assert.equal(verifyCanonical(record, signature, publicKey), true);
    assert.equal(fs.existsSync(sources[0]), false);
    assert.deepEqual(fs.readFileSync(sources[1]), original[1].bytes);
    assert.equal(fs.existsSync(join(f.x.id, '.lock')), false);

    const movedFile = join(f.x.id, partial.quarantineDir, names[0]);
    fs.writeFileSync(movedFile, 'changed fixture contents');
    assert.match((await apply()).error, /differs from its manifest/);
    assert.equal(records().length, 2);
    assert.equal(fs.existsSync(join(f.x.id, '.lock')), false);
    fs.writeFileSync(movedFile, original[0].bytes);

    const resumed = await apply();
    assert.equal(resumed.ok, true, resumed.error);
    assert.equal(resumed.quarantineDir, join(f.x.id, partial.quarantineDir));
    assert.deepEqual(resumed.moved.map(move => move.name), names);
    assert.deepEqual(renames, [sources[0], sources[1], sources[1]]);
    for (const [index, name] of names.entries()) {
      const destination = join(resumed.quarantineDir, name);
      assert.equal(fs.statSync(destination).ino, original[index].ino);
      assert.deepEqual(fs.readFileSync(destination), original[index].bytes);
    }
    const completed = records().at(-1);
    assert.equal(completed.outcome, 'completed');
    assert.deepEqual(completed.hashes.map(hash => hash.name), names);
    assert.equal(fs.existsSync(join(f.x.id, '.lock')), false);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); clean(f.x); }
});

test('MCP checks the pinned, active signer and the current grant on every apply', async () => {
  const f = operatorFixture();
  try {
    const slot = redundantFixture(f.x);
    const grant = f.grant();
    const other = generateKeyPairSync('ed25519');
    const otherPublic = other.publicKey.export({ type: 'spki', format: 'pem' });
    const store = createLocalStore({ root: f.x.root });
    store.addInstanceKey(swarm, otherPublic);
    f.setSigner({ instance: swarm, privateKeyPem: other.privateKey.export({ type: 'pkcs8', format: 'pem' }) });
    assert.match((await f.call({ apply: true })).error, /requires an explicit owner-issued/);
    f.setSigner(f.signer);
    const revoke = cli([...f.ownerArgs, '--revoke-operator', grant.id], owner);
    assert.equal(revoke.code, 0, revoke.stderr);
    assert.match((await f.call({ apply: true })).error, /requires an explicit owner-issued/);
    assert.deepEqual(fs.readdirSync(f.x.commits), [slot.name]);
  } finally { clean(f.x); }
});

test('canonical lineId: sha256 of the exact journal record bytes, trailing LF included', () => {
  const x = setup('canonical');
  try {
    reclaimOrMint(x.root, unrelatedKey, unrelatedDeps(x));
    const bytes = fs.readFileSync(x.journal);
    assert.equal(bytes.at(-1), 10);
    const record = bytes.toString('utf8');
    const parsed = JSON.parse(record);
    assert.deepEqual(Object.keys(parsed), ['host', 'providerSessionId', 'workspaceId', 'instance', 'agentUuid', 'at']);
    assert.equal(record, JSON.stringify(parsed) + '\n', 'journal record = JSON.stringify(row) + one LF');
    assert.equal(bindingLineId(record), sha(bytes), 'lineId = sha256(record bytes incl. LF)');
    // Typical shell pitfalls: hashing without the LF, or with an extra LF (`jq -r .line`).
    assert.notEqual(bindingLineId(record), sha(record.slice(0, -1)));
    assert.notEqual(bindingLineId(record), sha(record + '\n'));
  } finally { clean(x); }
});

test('real crash between slot link and tmp unlink leaves a hard-linked tmp; stale inode receipt no longer fails unrelated resolutions', () => {
  const x = setup('crash');
  try {
    fixtureIdentity(x.root, 'claude:crashed:fixture00002', 'uuid-crashed');
    const key = { host: 'claude', providerSessionId: 'crashed-session', workspaceId: 'ws-fixture' };
    const url = pathToFileURL(join(import.meta.dirname, '../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/identity/bindings.js')).href;
    const script = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import {reclaimOrMint} from ${JSON.stringify(url)};
      const unlink=fs.unlinkSync;fs.unlinkSync=(p,...a)=>{if(String(p).includes('.json.tmp.'))process.exit(0);return unlink(p,...a);};syncBuiltinESMExports();
      reclaimOrMint(${JSON.stringify(x.root)},${JSON.stringify(key)},{verifyProof:()=>true,mint:()=>({instance:'claude:crashed:fixture00002',agentUuid:'uuid-crashed'}),now:()=>Date.now()});`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const names = fs.readdirSync(x.commits).sort();
    assert.equal(names.length, 2, names.join(','));
    const [slotName, tmpName] = names;
    assert.match(tmpName, /\.json\.tmp\./);
    assert.equal(fs.statSync(join(x.commits, tmpName)).nlink, 2);
    assert.equal(fs.statSync(join(x.commits, slotName)).ino, fs.statSync(join(x.commits, tmpName)).ino);
    assert.equal(fs.existsSync(x.journal) ? fs.readFileSync(x.journal, 'utf8') : '', '', 'crash happened before the journal append');
    // The crash also left the fence record behind; a dead holder is recovered by the ordinary succession.
    rewriteKeyInode(x, 'claude:crashed:fixture00002');

    const unrelated = reclaimOrMint(x.root, unrelatedKey, unrelatedDeps(x));
    assert.equal(unrelated.action, 'mint');
    assert.equal(findBinding(x.root, unrelatedKey).instance, 'claude:unrelated:fixture00001');
    assert.deepEqual(fs.readdirSync(x.commits).sort(), names, 'the isolated slot is neither rolled forward nor collected');
    assert.equal(fs.readFileSync(x.journal, 'utf8').includes('crashed-session'), false);

    const dry = cli(['doctor', '--identity-quarantine', '--root', x.root]);
    assert.equal(dry.code, 0, dry.stderr);
    const report = JSON.parse(dry.stdout);
    const slot = report.findings.find((f) => f.name === slotName);
    const tmp = report.findings.find((f) => f.name === tmpName);
    assert.equal(slot.verdict, 'INVALID-RECEIPT');
    assert.match(slot.receipt.reason, /inode changed/);
    assert.equal(slot.binding.providerSessionId, 'crashed-session');
    assert.equal(slot.lineId, slot.lineIdRecomputed);
    assert.equal(tmp.verdict, 'ORPHAN-TMP');
    assert.equal(tmp.linkedSlot, slotName);
    assert.deepEqual(report.apply.wouldMove, [tmpName]);
    assert.deepEqual(fs.readdirSync(x.commits).sort(), names, 'dry-run never changes anything');
  } finally { clean(x); }
});

test('dry-run verdicts: redundant (exact journal proof) vs pending vs invalid receipt vs superseded vs tmp', () => {
  const x = setup('verdicts');
  try {
    reclaimOrMint(x.root, unrelatedKey, unrelatedDeps(x));
    const redundant = writeSlot(x, row('claude', 'redundant-session', 'claude:redundant:fixture00003', 'uuid-r'));
    fs.appendFileSync(x.journal, redundant.line);
    rewriteKeyInode(x, 'claude:redundant:fixture00003');
    const pending = writeSlot(x, row('claude', 'pending-session', 'claude:pending:fixture00004', 'uuid-p'));
    const stale = writeSlot(x, row('claude', 'stale-session', 'claude:stale:fixture00005', 'uuid-s'));
    rewriteKeyInode(x, 'claude:stale:fixture00005');
    const superseded = writeSlot(x, { ...row('claude', 'unrelated-session', 'claude:old:fixture00006', 'uuid-o') });
    const orphanTmp = `${'c'.repeat(32)}.genesis.json.tmp.${EPOCH}`;
    fs.writeFileSync(join(x.commits, orphanTmp), '{"partial');
    const linkedTmp = `${redundant.name}.tmp.${EPOCH}`;
    fs.linkSync(join(x.commits, redundant.name), join(x.commits, linkedTmp));

    const { findings } = inspectIdentitySlots(x.root);
    const by = Object.fromEntries(findings.map((f) => [f.name, f]));
    assert.equal(by[redundant.name].verdict, 'REDUNDANT');
    assert.equal(by[redundant.name].committedAt.line, 2);
    assert.equal(by[redundant.name].committedAt.lineId, redundant.lineId);
    assert.equal(by[redundant.name].receipt.valid, false, 'a stale receipt does not matter once the line is durable');
    assert.equal(by[pending.name].verdict, 'PENDING');
    assert.equal(by[pending.name].receipt.valid, true);
    assert.equal(by[stale.name].verdict, 'INVALID-RECEIPT');
    assert.equal(by[superseded.name].verdict, 'SUPERSEDED');
    assert.equal(by[superseded.name].key.latest.line, 1);
    assert.equal(by[orphanTmp].verdict, 'ORPHAN-TMP');
    assert.equal(by[orphanTmp].linkedSlot, undefined);
    assert.equal(by[linkedTmp].linkedSlot, redundant.name);
    assert.deepEqual(findings.filter((f) => f.movableByDefault).map((f) => f.name).sort(), [redundant.name, linkedTmp, orphanTmp].sort());
  } finally { clean(x); }
});

test('apply moves only redundant slots and orphan tmp names, keeps pending ones, audits, and never deletes', () => {
  const x = setup('apply');
  try {
    reclaimOrMint(x.root, unrelatedKey, unrelatedDeps(x));
    const redundant = writeSlot(x, row('claude', 'redundant-session', 'claude:redundant:fixture00003', 'uuid-r'));
    fs.appendFileSync(x.journal, redundant.line);
    rewriteKeyInode(x, 'claude:redundant:fixture00003');
    const stale = writeSlot(x, row('claude', 'stale-session', 'claude:stale:fixture00005', 'uuid-s'));
    rewriteKeyInode(x, 'claude:stale:fixture00005');
    const linkedTmp = `${redundant.name}.tmp.${EPOCH}`;
    fs.linkSync(join(x.commits, redundant.name), join(x.commits, linkedTmp));
    const orphanTmp = `${'d'.repeat(32)}.genesis.json.tmp.${EPOCH}`;
    fs.writeFileSync(join(x.commits, orphanTmp), '{"partial');
    const journalBefore = fs.readFileSync(x.journal);
    const slotBytes = fs.readFileSync(join(x.commits, redundant.name));

    const refusedAgent = cli(['doctor', '--identity-quarantine', '--apply', '--root', x.root], { env: { CLAUDECODE: '1' }, ttys: { stdin: true, stdout: true } });
    assert.equal(refusedAgent.code, 2);
    assert.match(refusedAgent.stderr, /refused \(CLAUDECODE\)/);
    const refusedNoTty = cli(['doctor', '--identity-quarantine', '--apply', '--root', x.root], { env: {}, ttys: { stdin: false, stdout: true } });
    assert.equal(refusedNoTty.code, 2);
    assert.equal(fs.readdirSync(x.commits).length, 4, 'a refused apply changes nothing');

    const applied = cli(['doctor', '--identity-quarantine', '--apply', '--root', x.root], owner);
    assert.equal(applied.code, 0, applied.stderr);
    const result = JSON.parse(applied.stdout);
    assert.deepEqual(result.moved.map((m) => m.name).sort(), [redundant.name, linkedTmp, orphanTmp].sort());
    assert.deepEqual(result.retained, [{ name: stale.name, verdict: 'INVALID-RECEIPT' }]);
    assert.deepEqual(fs.readdirSync(x.commits), [stale.name]);
    const qdir = result.quarantineDir;
    assert.ok(qdir.startsWith(join(x.id, 'commits.quarantine')));
    assert.deepEqual(fs.readdirSync(qdir).sort(), [redundant.name, linkedTmp, orphanTmp, 'manifest.json'].sort());
    assert.deepEqual(fs.readFileSync(join(qdir, redundant.name)), slotBytes, 'moved, byte-identical, never deleted');
    const manifest = JSON.parse(fs.readFileSync(join(qdir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.moves.find((m) => m.to === redundant.name).committedAt.lineId, redundant.lineId);
    const audit = fs.readFileSync(join(x.id, 'commits.quarantine', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, 'identity-slot-quarantine');
    assert.deepEqual(fs.readFileSync(x.journal), journalBefore, 'bindings.jsonl is never rewritten');

    const explicitUnknown = cli(['doctor', '--identity-quarantine', '--apply', '--include-slot', 'nope.json', '--root', x.root], owner);
    assert.equal(explicitUnknown.code, 2);
    assert.deepEqual(fs.readdirSync(x.commits), [stale.name]);
    const explicit = cli(['doctor', '--identity-quarantine', '--apply', '--include-slot', stale.name, '--root', x.root], owner);
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.deepEqual(JSON.parse(explicit.stdout).moved, [{ name: stale.name, verdict: 'INVALID-RECEIPT', explicit: true }]);
    assert.deepEqual(fs.readdirSync(x.commits), []);
    assert.equal(fs.readFileSync(join(x.id, 'commits.quarantine', 'audit.jsonl'), 'utf8').trim().split('\n').length, 2);
  } finally { clean(x); }
});

test('apply rolls a provable pending slot forward through the fence, then quarantines it as redundant', () => {
  const x = setup('rollforward');
  try {
    const pending = writeSlot(x, row('claude', 'pending-session', 'claude:pending:fixture00004', 'uuid-p'));
    assert.equal(inspectIdentitySlots(x.root).findings[0].verdict, 'PENDING');
    const applied = cli(['doctor', '--identity-quarantine', '--apply', '--root', x.root], owner);
    assert.equal(applied.code, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).moved, [{ name: pending.name, verdict: 'REDUNDANT', explicit: false }]);
    assert.equal(fs.readFileSync(x.journal, 'utf8'), pending.line);
  } finally { clean(x); }
});

test('registry lock contention while preparing slot receipts is a retryable LockTimeoutError, not a missing proof', async () => {
  const x = setup('contention');
  let holder;
  try {
    writeSlot(x, row('claude', 'pending-session', 'claude:pending:fixture00004', 'uuid-p'));
    const locks = pathToFileURL(join(import.meta.dirname, '../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/local-files/locks.js')).href;
    const script = `import {withLockSync} from ${JSON.stringify(locks)};withLockSync(${JSON.stringify(join(x.root, 'registry', '.lock'))},()=>{process.stdout.write('held\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,3000);},{timeoutMs:2000});`;
    holder = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => { holder.stdout.on('data', (b) => { if (String(b).includes('held')) resolve(); }); holder.on('exit', (c) => reject(new Error(`holder exited ${c}`))); });
    assert.throws(() => prepareBindingSlots(x.id), (e) => e.name === 'LockTimeoutError' && e.lockPath === join(x.root, 'registry', '.lock') && e.code === undefined);
  } finally { if (holder && holder.exitCode === null) holder.kill('SIGKILL'); clean(x); }
});

test('same MCP connection: identity_storage_failed on an invalid slot heals after the operator quarantine, without reconnect', async () => {
  const x = setup('connection');
  let controller;
  try {
    fs.mkdirSync(x.commits, { recursive: true });
    const bad = `${'e'.repeat(32)}.genesis.json`;
    fs.writeFileSync(join(x.commits, bad), '{"incomplete');
    // The production binding path, in a worker-like child process, refuses the store with
    // this slot (global barrier, non-retryable) and exits leaving its retained fence behind.
    fixtureIdentity(x.root, 'claude:unrelated:fixture00001', 'uuid-unrelated');
    const url = pathToFileURL(join(import.meta.dirname, '../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/identity/bindings.js')).href;
    const script = `import {reclaimOrMint} from ${JSON.stringify(url)};try{reclaimOrMint(${JSON.stringify(x.root)},${JSON.stringify(unrelatedKey)},{verifyProof:()=>false,mint:()=>({instance:'claude:unrelated:fixture00001',agentUuid:'uuid-unrelated'}),now:()=>Date.now()});process.stdout.write('{}');}catch(e){process.stdout.write(JSON.stringify({cause:e.cause,message:e.message}));}`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const failure = JSON.parse(child.stdout);
    assert.equal(failure.cause, 'identity_storage_failed');
    assert.match(failure.message, /incomplete slot/);

    let spawns = 0; const workers = [];
    controller = createIdentityController({
      request: { root: x.root, host: 'agent', cwd: x.dir }, timeoutMs: 5000, retryMinIntervalMs: 30000,
      spawnWorker: () => { spawns++; const w = {}; workers.push(w); return { onResolved(cb) { w.resolved = cb; }, onError(cb) { w.error = cb; }, onExitWithoutResult() {}, cancel() {} }; },
      activate: () => ({ ok: true, sessionId: 'sess:connection' })
    });
    controller.start();
    workers[0].error('identity_storage_failed', failure.message);
    const launches = [];
    const server = createMcpServer({ root: x.root, storeInitialize: false, identity: controller, runExecutor: (request) => { launches.push(request); return { launched: true }; } });
    const workspace = join(import.meta.dirname, '..');
    const run = async () => { const res = await server.callTool('h2a_run', { profile: 'claude', name: 'fixture-run', workspace, prompt: 'fixture', background: true }); const text = res?.content?.[0]?.text; return text ? JSON.parse(text) : (res ?? {}); };

    const failed = await run();
    assert.equal(failed.error, 'identity_failed');
    assert.equal(failed.cause, 'identity_storage_failed');
    assert.equal(failed.retryable, false);
    assert.match(failed.message, /reconnect the h2a MCP server/);
    assert.match(failed.message, /--identity-quarantine/);
    assert.equal((await run()).error, 'identity_failed', 'an unchanged store never re-attempts');
    assert.equal(spawns, 1);

    const applied = cli(['doctor', '--identity-quarantine', '--apply', '--include-slot', bad, '--root', x.root], owner);
    assert.equal(applied.code, 0, applied.stderr);
    const appliedReport = JSON.parse(applied.stdout);
    assert.deepEqual(appliedReport.moved, [{ name: bad, verdict: 'INVALID-SLOT', explicit: true }]);
    assert.match(appliedReport.reconnect, /reconnect the h2a MCP server/);

    const pending = await run();
    assert.equal(pending.state ?? pending.error, 'identity_pending', 'the same connection re-evaluates once the commits changed');
    assert.equal(spawns, 2);
    for (let i = 0; i < 5; i++) await run();
    assert.equal(spawns, 2, 'one re-evaluation per change, never a loop');
    workers[1].resolved({ instance: 'agent:x', host: 'agent', action: 'override', privateKeyPath: '', publicKeyPath: '' });
    assert.equal(controller.status().state, 'identity_ready');
    const launched = await run();
    assert.notEqual(launched.error, 'identity_failed');
    assert.equal(launches.length, 1, 'h2a_run of the SAME connection reaches the launcher');
  } finally { controller?.cancel('transport_closed'); clean(x); }
});

test('a storage failure that fails again after a change re-arms and waits for the next change', () => {
  const x = setup('rearm');
  let controller;
  try {
    fs.mkdirSync(x.commits, { recursive: true });
    let spawns = 0; const workers = [];
    controller = createIdentityController({
      request: { root: x.root, host: 'agent', cwd: x.dir }, timeoutMs: 5000, retryMinIntervalMs: 0,
      spawnWorker: () => { spawns++; const w = {}; workers.push(w); return { onResolved(cb) { w.resolved = cb; }, onError(cb) { w.error = cb; }, onExitWithoutResult() {}, cancel() {} }; },
      activate: () => ({ ok: true, sessionId: 'sess:rearm' })
    });
    controller.start();
    workers[0].error('identity_storage_failed', 'Identity binding commit integrity: incomplete slot');
    assert.equal(controller.retry(), false);
    fs.writeFileSync(join(x.commits, 'stray.txt'), 'x');
    assert.equal(controller.retry(), true);
    workers[1].error('identity_storage_failed', 'Identity binding commit integrity: unsupported slot name');
    assert.equal(controller.retry(), false, 'the new failure re-arms on the current fingerprint');
    assert.equal(spawns, 2);
    const other = createIdentityController({
      request: { root: x.root, host: 'agent', cwd: x.dir }, timeoutMs: 5000, retryMinIntervalMs: 0,
      spawnWorker: () => ({ onResolved() {}, onError(cb) { cb('identity_proof_failed', 'proof'); }, onExitWithoutResult() {}, cancel() {} }),
      activate: () => ({ ok: true, sessionId: 'sess:other' })
    });
    other.start();
    fs.writeFileSync(join(x.commits, 'stray2.txt'), 'x');
    assert.equal(other.retry(), false, 'other permanent causes stay terminal');
    other.cancel('transport_closed');
  } finally { controller?.cancel('transport_closed'); clean(x); }
});
