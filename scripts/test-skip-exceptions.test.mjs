// Skip-exception tracking guard (review #718: expiry was never enforced).
// An allowedSkips entry only authorizes its exact file/name/status while it
// carries owner + ticket + a well-formed, unexpired expiry. Uses temp dirs
// only; never touches live state.
// Run: node --test scripts/test-skip-exceptions.test.mjs (also wired in CI).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSkipExceptionUsable, readInventory, verifyExecutionReport } from './test-execution-evidence.mjs';
import { policyFor } from './test-inventory.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const TRACKING_TICKET = 'https://github.com/rhanka/h2a/issues/719';

const entry = (over = {}) => ({
  file: 'a.test.js',
  fullName: 'a skipped case',
  status: 'skipped',
  reason: 'tracked flake',
  owner: 'h2a release captain (h-cond)',
  ticket: TRACKING_TICKET,
  expiry: '2099-12-31',
  ...over,
});

function writeLab(entries) {
  const lab = mkdtempSync(join(tmpdir(), 'skip-exceptions-'));
  mkdirSync(join(lab, 'scripts'), { recursive: true });
  mkdirSync(join(lab, 'packages/h2a-runtime'), { recursive: true });
  writeFileSync(join(lab, 'scripts/test-inventory.json'), '{}');
  writeFileSync(join(lab, 'packages/h2a-runtime/package.json'), JSON.stringify({ version: '0.98.4' }));
  writeFileSync(join(lab, 'scripts/test-non-tests-0986.json'), JSON.stringify({ schemaVersion: 1, release: '0.98.6', entries: [] }));
  writeFileSync(join(lab, 'scripts/test-skip-exceptions.json'), JSON.stringify(entries));
  return lab;
}

function withLab(entries, fn) {
  const lab = writeLab(entries);
  try {
    return fn(lab);
  } finally {
    rmSync(lab, { recursive: true, force: true });
  }
}

const skippedReport = (file, name) => ({
  success: true, numTotalTests: 1, numPassedTests: 0, numFailedTests: 0, numPendingTests: 1, numTodoTests: 0,
  testResults: [{ name: file, status: 'passed', assertionResults: [{ fullName: name, status: 'skipped' }] }],
});

describe('skip exception usability', () => {
  it('rejects an expired fixture entry', () => {
    const file = join(tmpdir(), 'skip-expiry-fixture.test.js');
    const report = skippedReport(file, 'a skipped case');
    const failures = verifyExecutionReport(report, [file], { allowedSkips: [{ ...entry(), file, expiry: '2020-01-01' }] });
    assert.ok(failures.some((f) => f.includes('not an authorized test result')), failures.join('\n'));
  });

  for (const missing of ['owner', 'ticket', 'expiry']) {
    it(`rejects a fixture entry without ${missing}`, () => {
      const file = join(tmpdir(), 'skip-expiry-fixture.test.js');
      const candidate = { ...entry(), file };
      delete candidate[missing];
      const observed = skippedReport(file, 'a skipped case');
      const rejected = verifyExecutionReport(observed, [file], { allowedSkips: [candidate] });
      assert.ok(rejected.some((f) => f.includes('not an authorized test result')), rejected.join('\n'));
    });
  }

  it('rejects a malformed expiry', () => {
    assert.equal(isSkipExceptionUsable(entry({ expiry: '21-12-2026' })), false);
    assert.equal(isSkipExceptionUsable(entry({ expiry: '' })), false);
  });

  it('accepts a valid tracked entry', () => {
    const file = join(tmpdir(), 'skip-expiry-fixture.test.js');
    const report = skippedReport(file, 'a skipped case');
    assert.deepEqual(verifyExecutionReport(report, [file], { allowedSkips: [{ ...entry(), file }] }), []);
    assert.equal(isSkipExceptionUsable(entry()), true);
  });
});

describe('policyFor skip validation', () => {
  it('refuses an expired entry', () => {
    assert.throws(() => withLab([entry({ expiry: '2020-01-01' })], (lab) => policyFor(lab, {})), /expired/);
  });

  for (const missing of ['owner', 'ticket', 'expiry']) {
    it(`refuses an entry without ${missing}`, () => {
      const candidate = entry();
      delete candidate[missing];
      assert.throws(() => withLab([candidate], (lab) => policyFor(lab, {})), /invalid skip exception/);
    });
  }

  it('accepts a valid tracked entry', () => {
    withLab([entry()], (lab) => {
      const policy = policyFor(lab, {});
      assert.equal(policy.allowedSkips.length, 1);
      assert.equal(policy.allowedSkips[0].file, join(lab, 'a.test.js'));
    });
  });

  it('production policy carries owner, ticket and a future expiry on every skip', () => {
    const today = new Date().toISOString().slice(0, 10);
    const policy = policyFor(ROOT, readInventory(ROOT));
    assert.ok(policy.allowedSkips.length > 0);
    for (const skip of policy.allowedSkips) {
      assert.ok(skip.owner && skip.owner.trim(), skip.fullName);
      assert.equal(skip.ticket, TRACKING_TICKET, skip.fullName);
      assert.match(skip.expiry, /^\d{4}-\d{2}-\d{2}$/, skip.fullName);
      assert.ok(skip.expiry >= today, `${skip.fullName} expired ${skip.expiry}`);
    }
  });
});
