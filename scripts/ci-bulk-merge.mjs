// Seal the one bulk proof the consumers import from the two half proofs of this run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BULK_FILES, BULK_PARTS, bulkContext, bulkInventory, mergeBulkParts } from './bulk-ci-evidence.mjs';

process.umask(0o022);
const root = fileURLToPath(new URL('..', import.meta.url)), context = bulkContext(root);
const workPath = name => {
  const value = process.env[name];
  assert.ok(value && resolve(value).startsWith(join(root, 'tmp') + '/'), `${name} must be under the work folder`);
  return value;
};
const input = workPath('H2A_TEST_CI_BULK_PARTS'), output = workPath('H2A_TEST_CI_BULK_OUTPUT');
assert.ok(!fs.existsSync(output), 'stale bulk output refused');
const parts = Object.fromEntries(Object.keys(BULK_PARTS).map(part => {
  const path = join(input, part, 'proof.json'), info = fs.lstatSync(path);
  assert.ok(info.isFile() && !info.isSymbolicLink(), 'bulk half proof must be a regular file');
  return [part, JSON.parse(fs.readFileSync(path, 'utf8'))];
}));
const envelope = mergeBulkParts(parts, context, bulkInventory(root));
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
fs.writeFileSync(join(output, 'proof.json.tmp'), JSON.stringify(envelope) + '\n', { flag: 'wx', mode: 0o600 });
fs.renameSync(join(output, 'proof.json.tmp'), join(output, 'proof.json'));
console.log(`Bulk proof sealed from ${Object.keys(parts).length} halves: ${BULK_FILES.length} files, ${envelope.report.numPassedTests} cases`);
