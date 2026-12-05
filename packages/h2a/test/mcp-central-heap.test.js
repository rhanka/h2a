import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentIdentity } from '../dist/runtime/handover/admission.js';
import { OperationLedger, OwnershipRegistry, SYNC_HYDRATE_FILE_CEILING } from '../dist/runtime/handover/ownership.js';
import { createCentralMemoryReporter } from '../dist/runtime/central-memory.js';

const UI_RENDER = new URL('../dist/runtime/mcp/ui-render/index.js', import.meta.url).href;
const MB = 1024 * 1024;

test('heap: every attached session shares one verified UI asset set and validator', () => {
  // Measured after a forced collection, in a child: --expose-gc stays out of the suite.
  const script = `
    import { createUiRenderModule } from ${JSON.stringify(UI_RENDER)};
    const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
    const first = createUiRenderModule();
    const before = heap();
    const modules = [];
    for (let index = 0; index < 40; index++) modules.push(createUiRenderModule());
    const perModule = (heap() - before) / modules.length;
    const shared = modules.every(module => module.assets === first.assets && module.validator === first.validator);
    console.log(JSON.stringify({ perModule, shared }));
  `;
  const run = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const { perModule, shared } = JSON.parse(run.stdout);
  assert.equal(shared, true, 'default modules must reuse the vendored assets and validator');
  // About 350 KB per session before sharing; the remainder is per-session handlers.
  assert.ok(perModule < 96 * 1024, `heap retained per attached session: ${Math.round(perModule / 1024)} KB`);
});

test('heap: the ledger does not keep the startup listing of root files', async t => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'central-heap-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Unrelated JSON names are enough to take the background path without ledger content.
  for (let index = 0; index <= SYNC_HYDRATE_FILE_CEILING; index++) {
    fs.writeFileSync(join(directory, `fixture-${index}.json`), '{}\n', { mode: 0o600 });
  }
  const registry = new OwnershipRegistry({ directory, generation: randomUUID(), processIdentity: currentIdentity() });
  assert.ok(registry._initialJsonNames.length > SYNC_HYDRATE_FILE_CEILING);
  const ledger = new OperationLedger(registry);
  t.after(() => ledger.stopMigration());
  assert.equal(registry._initialJsonNames, undefined);
  while (!ledger.ledgerMigrationComplete && !ledger.migrationError) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(ledger.migrationError, null);
});

test('heap: the central reports its heap when it moves, at most once per interval', () => {
  let now = 0, heapUsed = 100 * MB;
  const lines = [];
  const report = createCentralMemoryReporter({
    write: line => lines.push(line), now: () => now, context: () => ({ attachments: 19 }),
    sample: () => ({ heapUsed, rss: 300 * MB, external: 4 * MB })
  });
  now = 59_999; report();
  assert.equal(lines.length, 0, 'nothing is sampled before the first interval');
  now = 60_000; report();
  assert.ok(lines.length === 1 && lines[0].endsWith('\n'));
  const first = JSON.parse(lines[0]);
  assert.deepEqual({ ...first, heapLimitMb: 0 }, { event: 'central.memory', heapUsedMb: 100, heapLimitMb: 0, rssMb: 300, externalMb: 4, attachments: 19 });
  assert.ok(first.heapLimitMb > 0);
  now = 120_000; heapUsed = 120 * MB; report();
  assert.equal(lines.length, 1, 'a move below the threshold is not reported');
  now = 180_000; heapUsed = 140 * MB; report();
  assert.equal(JSON.parse(lines[1]).heapUsedMb, 140);
  now = 180_001; heapUsed = 400 * MB; report();
  assert.equal(lines.length, 2, 'the sampling interval bounds the log');
  now = 240_000; report();
  assert.equal(JSON.parse(lines[2]).heapUsedMb, 400);
  now = 240_000 + 600_000; report();
  assert.equal(lines.length, 4, 'an unchanged heap is still reported periodically');
});
