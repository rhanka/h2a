import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentIdentity } from '../dist/runtime/handover/admission.js';
import { OperationLedger, OwnershipRegistry } from '../dist/runtime/handover/ownership.js';

test('archive retention: old operations and effects are pruned, launch delegations and other families kept', async t => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'central-archive-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = join(directory, 'archive'), manifestPath = join(archive, 'manifest.jsonl'), manifest = [];
  const seed = (batch, files) => {
    fs.mkdirSync(join(archive, batch), { recursive: true, mode: 0o700 });
    const record = { batchDir: batch, reason: 'compact', operations: [], effects: [], launches: [] };
    for (const [name, value] of Object.entries(files)) {
      fs.writeFileSync(join(archive, batch, name), `${JSON.stringify(value)}\n`, { mode: 0o600 });
      record[name.startsWith('operation-') ? 'operations' : name.startsWith('effect-') ? 'effects' : 'launches'].push(name);
    }
    manifest.push(JSON.stringify(record));
  };
  const plain = { result: { completed: true } }, delegation = { result: { type: 'launch-delegation' } };
  seed('batch-20261130', { 'operation-a1.json': plain, 'operation-a2.json': plain, 'effect-a3.json': plain, 'effect-a4.json': delegation, 'launch-a5.json': plain });
  seed('batch-20261203', { 'operation-b1.json': plain, 'effect-b2.json': plain });
  seed('batch-20261204', { 'operation-c1.json': plain, 'effect-c2.json': plain });
  manifest.push(JSON.stringify({ batchDir: null, reason: 'restore', operations: ['operation-z9.json'] }));
  fs.writeFileSync(manifestPath, `${manifest.join('\n')}\n`, { mode: 0o600 });
  const open = () => new OperationLedger(new OwnershipRegistry({ directory, generation: randomUUID(), processIdentity: currentIdentity() }), { skipAutoMigration: true });
  const ledger = open(), now = new Date('2026-12-04T20:00:00Z');
  const list = batch => fs.readdirSync(join(archive, batch)).sort();
  assert.deepEqual(await ledger.pruneArchive({ now, limit: 2 }), { removed: 2, done: false });
  assert.match(fs.readFileSync(manifestPath, 'utf8'), /operation-a1/, 'the manifest waits for a completed pass');
  assert.deepEqual(await ledger.pruneArchive({ now, limit: 2 }), { removed: 1, done: true });
  assert.deepEqual(list('batch-20261130'), ['effect-a4.json', 'launch-a5.json']);
  assert.deepEqual(list('batch-20261203'), ['effect-b2.json', 'operation-b1.json'], 'a batch younger than two days is kept');
  const lines = fs.readFileSync(manifestPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines[0], { batchDir: 'batch-20261130', reason: 'compact', operations: [], effects: ['effect-a4.json'], launches: ['launch-a5.json'] });
  assert.deepEqual(lines.map(line => line.reason), ['compact', 'compact', 'compact', 'restore']);
  // The running ledger and a restarted one agree on what is still archived.
  for (const current of [ledger, open()]) assert.deepEqual([current.archivedOperations.size, current.archivedEffects.size], [2, 3]);
  assert.deepEqual(await ledger.pruneArchive({ now }), { removed: 0, done: true });
  // Size cap: the oldest remaining batch goes first, the current UTC day never does.
  assert.deepEqual(await ledger.pruneArchive({ now, maxBytes: 3 * 4096 }), { removed: 2, done: true });
  assert.deepEqual([list('batch-20261203'), list('batch-20261204')], [[], ['effect-c2.json', 'operation-c1.json']]);
  assert.doesNotMatch(fs.readFileSync(manifestPath, 'utf8'), /batch-20261203/);
});
