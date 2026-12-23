import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const handover = new URL('../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/handover/', import.meta.url);
const script = `
  import fs, { readSync, mkdirSync } from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { startSupervisorWatchdog } from '${handover}supervisor-watchdog.js';
  import { mutationLock, mutationLockAsync, writerDirectory } from '${handover}mutation.js';
  const root = process.cwd();
  const directory = writerDirectory(root);
  mkdirSync(directory, { mode: 0o700 });
  if (process.env.SCENARIO === 'unsupported') delete process.report.excludeEnv;
  // Model an external runtime directory while keeping the fixture in repo scratch.
  const exists = fs.existsSync;
  if (process.env.SCENARIO === 'checkout') mkdirSync(root + '/.git');
  else fs.existsSync = path => !String(path).endsWith('/.git') && exists(path);
  syncBuiltinESMExports();
  startSupervisorWatchdog({
    endpoint: 'http://127.0.0.1:9/mcp', intervalMs: 100, timeoutMs: 100, maxFailures: 3,
    root, logDirectory: root
  });
  fs.existsSync = exists;
  syncBuiltinESMExports();
  const armed = ['enabled', 'native'].includes(process.env.SCENARIO);
  if (process.report.reportOnSignal !== armed) throw new Error('unexpected signal reporting state');
  if (armed && (process.report.signal !== 'SIGUSR2' || process.report.excludeEnv !== true)) {
    throw new Error('missing signal or redaction');
  }
  function freezeWithMutationHeld() {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
  }
  if (process.env.SCENARIO === 'native') {
    mutationLock(directory, () => {}, { label: 'already-released' });
    readSync(0, Buffer.alloc(1), 0, 1, null);
  } else if (process.env.SCENARIO === 'checkout') {
    mutationLock(directory, freezeWithMutationHeld, { bothLocks: true, label: 'bad\\nlabel' });
  } else {
    await mutationLockAsync(directory, freezeWithMutationHeld, { label: 'fixture-write' });
  }
`;

async function freeze(t, scenario, seed = false) {
  const dir = mkdtempSync(join(tmpdir(), 'central-freeze-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reports = join(dir, 'freeze-reports');
  if (seed) {
    mkdirSync(reports, { mode: 0o700 });
    for (let i = 0; i < 5; ++i) writeFileSync(join(reports, `freeze-100000000000${i}-1.json`), '{}');
  }
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: dir, timeout: 8000, env: {
      HOME: dir, TMPDIR: dir, SCENARIO: scenario, FREEZE_CANARY: 'fictitious-env-value',
      ...(scenario === 'off' && { H2A_CENTRAL_FREEZE_REPORT: '0' })
    }
  });
  let stderr = '', decision;
  child.stderr.on('data', chunk => {
    stderr += chunk;
    if (stderr.includes('event_loop_unresponsive (watchdog)')) decision ??= performance.now();
  });
  const [code, signal] = await once(child, 'close');
  const elapsed = performance.now() - decision;
  assert.equal(code, null, stderr);
  assert.equal(signal, 'SIGKILL', stderr);
  // Includes the existing 150 ms grace period. Also exercise a native read that
  // cannot service a V8 interrupt, so success cannot mask an unbounded wait.
  assert.ok(elapsed < 1500, `decision to kill took ${elapsed} ms: ${stderr}`);
  const logPath = join(dir, 'mcp-central.log');
  const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  const files = existsSync(reports) ? readdirSync(reports) : [];
  return { pid: child.pid, stderr, log, reports, files };
}

test('FREEZE_EVIDENCE_REPORT_AND_LOCK_HOLDER_BEFORE_KILL', async t => {
  const { pid, stderr, log, reports, files } = await freeze(t, 'enabled', true);
  const current = files.filter(name => name.endsWith(`-${pid}.json`));
  assert.equal(current.length, 1, stderr);
  assert.equal(files.length, 5);
  assert.ok(!files.includes('freeze-1000000000000-1.json'));
  const raw = readFileSync(join(reports, current[0]), 'utf8');
  assert.doesNotMatch(raw, /FREEZE_CANARY|fictitious-env-value|"environmentVariables"|"networkInterfaces"/);
  const report = JSON.parse(raw);
  assert.equal(report.header.processId, pid);
  assert.equal(report.header.threadId, 0);
  assert.match(report.javascriptStack.stack.join('\n'), /freezeWithMutationHeld/);
  assert.match(log, new RegExp(`^.*mutation_lock holder pid=${pid} acquiredAt=([0-9]+) label=fixture-write ageMs=([0-9]+)\\n$`));
  const [, acquired, age] = log.match(/acquiredAt=(\d+) .*ageMs=(\d+)/);
  assert.ok(Number(age) > 0 && Number(acquired) + Number(age) <= Date.now());

  const off = await freeze(t, 'off');
  assert.deepEqual(off.files, []);
  assert.equal(off.log, '');
});

test('watchdog bounds the wait for a stuck native call and forgets released holders', async t => {
  const { log, files } = await freeze(t, 'native', true);
  assert.equal(files.length, 5);
  assert.match(log, /mutation_lock holder unknown/);
  assert.doesNotMatch(log, /already-released/);
});

test('watchdog fails closed without report environment exclusion', async t => {
  const { stderr, files, log } = await freeze(t, 'unsupported');
  assert.deepEqual(files, []);
  assert.equal(stderr.split('freeze report disabled: excludeEnv unsupported').length, 2);
  assert.match(log, /mutation_lock holder pid=/);
});

test('watchdog avoids checkout reports and omits invalid labels from sync holds', async t => {
  const { log, files, pid } = await freeze(t, 'checkout');
  assert.deepEqual(files, []);
  assert.match(log, new RegExp(`^h2a mcp-central: mutation_lock holder pid=${pid} acquiredAt=[0-9]+ ageMs=[0-9]+\\n$`));
});
