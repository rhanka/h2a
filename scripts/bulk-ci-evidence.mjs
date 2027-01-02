import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { m17Context, verifyProofContext } from './m17-ci-evidence.mjs';
import { BULK_FILES, BULK_PARTS } from './bulk-test-files.mjs';
import { verifyExecutionReport } from './test-execution-evidence.mjs';
import { declaredTests } from './test-inventory.mjs';

export { BULK_FILES, BULK_PARTS };
export function bulkInventory(root) {
  const inventory = JSON.parse(fs.readFileSync(join(root, 'scripts/bulk-test-inventory.json'), 'utf8'));
  assert.deepEqual(Object.keys(inventory).sort(), [...BULK_FILES].sort());
  for (const file of BULK_FILES) {
    const names = inventory[file];
    assert.ok(Array.isArray(names) && names.length > 0 && names.every(n => typeof n === 'string' && n));
    assert.equal(new Set(names).size, names.length);
    for (const { fullName } of declaredTests(fs.readFileSync(join(root, file), 'utf8'), file))
      assert.ok(names.includes(fullName), `bulk declaration missing from inventory: ${file}: ${fullName}`);
  }
  return inventory;
}
export function bulkContext(root, env = process.env) {
  const context = m17Context(root, env);
  const files = [...BULK_FILES, 'scripts/bulk-test-files.mjs', 'scripts/bulk-test-inventory.json',
    'scripts/bulk-ci-evidence.mjs', 'scripts/ci-bulk-proof.mjs', 'scripts/ci-bulk-merge.mjs', 'scripts/run-node-tests.mjs',
    'scripts/prepare-mh-test-fixtures.mjs', 'scripts/test-inventory.mjs', 'scripts/ci-owned-process.mjs',
    'packages/h2a/test/helpers/native-isolation.js', '.github/workflows/ci.yml',
    'packages/h2a/test/bulk-ci-evidence.test.js'];
  return { ...context, inputs: { ...context.inputs, ...Object.fromEntries(files.map(file =>
    [file, createHash('sha256').update(fs.readFileSync(join(root, file))).digest('hex')])) } };
}
const ENVELOPE = ['schema', 'context', 'report', 'exit', 'cleanup'];
// One sealed run of a fixed file list: all of BULK_FILES, or one of its halves.
function verifyRun(envelope, expected, inventory, files) {
  assert.equal(envelope.schema, 1);
  verifyProofContext(envelope.context, expected, 'bulk proof provenance/source inputs differ');
  assert.deepEqual(envelope.exit, { code: 0, signal: null, survivingOwnedProcesses: 0 });
  assert.deepEqual(envelope.cleanup, { privateStateRemoved: true, fixturesRemoved: true });
  assert.deepEqual(Object.keys(inventory).sort(), [...BULK_FILES].sort());
  const report = envelope.report;
  assert.equal(report.success, true);
  assert.deepEqual(report.testResults.map(r => r.name).sort(), [...files].sort(), 'exact relative bulk identities required');
  for (const row of report.testResults) assert.deepEqual(row.assertionResults.map(a => a.fullName).sort(),
    [...inventory[row.name]].sort(), `complete bulk case identities required: ${row.name}`);
  const requiredTests = Object.fromEntries(files.map(file => [file, inventory[file]]));
  assert.deepEqual(verifyExecutionReport(report, files, { requiredTests }), []);
  return report;
}
export function verifyBulkEnvelope(envelope, expected, inventory) {
  assert.deepEqual(Object.keys(envelope).sort(), [...ENVELOPE].sort());
  return verifyRun(envelope, expected, inventory, BULK_FILES);
}
export function verifyBulkPartEnvelope(envelope, part, expected, inventory) {
  assert.ok(Object.hasOwn(BULK_PARTS, part), 'unknown bulk half');
  assert.deepEqual(Object.keys(envelope).sort(), [...ENVELOPE, 'part'].sort());
  assert.equal(envelope.part, part, 'bulk half identity differs');
  return verifyRun(envelope, expected, inventory, BULK_PARTS[part]);
}
/** The one proof the consumers import: both halves verified, then the whole verified as before. */
export function mergeBulkParts(parts, expected, inventory) {
  assert.deepEqual(Object.keys(parts).sort(), Object.keys(BULK_PARTS).sort(), 'both bulk halves are required');
  const reports = Object.keys(BULK_PARTS).map(part => verifyBulkPartEnvelope(parts[part], part, expected, inventory));
  const rows = reports.flatMap(report => report.testResults);
  assert.equal(rows.length, BULK_FILES.length, 'bulk halves overlap or leave a hole');
  const sum = key => reports.reduce((total, report) => total + report[key], 0);
  const envelope = {
    schema: 1,
    context: expected,
    report: { success: true, numTotalTests: sum('numTotalTests'), numPassedTests: sum('numPassedTests'),
      numFailedTests: sum('numFailedTests'), numPendingTests: sum('numPendingTests'), numTodoTests: sum('numTodoTests'),
      testResults: BULK_FILES.map(file => rows.find(row => row.name === file)) },
    exit: { code: 0, signal: null, survivingOwnedProcesses: 0 },
    cleanup: { privateStateRemoved: true, fixturesRemoved: true },
  };
  verifyBulkEnvelope(envelope, expected, inventory);
  return envelope;
}
export function bulkPartition(files, envelope, context, root, inventory) {
  const full = files.map(file => resolve(root, file));
  assert.equal(new Set(full).size, full.length, 'duplicate full inventory identity');
  const external = BULK_FILES.map(file => resolve(root, file));
  for (const file of external) assert.equal(full.filter(value => value === file).length, 1, 'bulk identity absent from discovery');
  const report = verifyBulkEnvelope(envelope, context, inventory);
  const local = files.filter(file => !external.includes(resolve(root, file)));
  assert.equal(local.length + report.testResults.length, files.length);
  assert.equal(new Set([...local.map(file => resolve(root, file)), ...external]).size, files.length);
  return { local, report: { ...report, testResults: report.testResults.map(row => ({ ...row, name: resolve(root, row.name) })) } };
}
export function loadBulkPartition(files, root, env = process.env) {
  if (env.H2A_TEST_CI_BULK_REPORT === undefined) return { local: files, report: null };
  assert.ok(env.H2A_TEST_CI_BULK_REPORT, 'explicit empty bulk proof configuration');
  const context = bulkContext(root, env), path = env.H2A_TEST_CI_BULK_REPORT, info = fs.lstatSync(path);
  assert.ok(info.isFile() && !info.isSymbolicLink(), 'bulk proof must be a regular file');
  return bulkPartition(files, JSON.parse(fs.readFileSync(path, 'utf8')), context, root, bulkInventory(root));
}
