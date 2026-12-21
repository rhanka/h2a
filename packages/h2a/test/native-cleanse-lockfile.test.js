import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { candidate, json } from './helpers/cleanse-artifact.mjs';

test('L0 candidate rejects a transitive version absent from package-lock.json', t => {
  const a = candidate(t);
  const lock = json(join(a.source, 'package-lock.json')).packages;
  a.install();
  a.verify();
  const ai = join(a.prefix, 'lib/node_modules/ai/package.json');
  assert.equal(json(ai).version, lock['node_modules/ai'].version);
  const lockedPlatformKey = lock['packages/h2a/node_modules/@sentropic/mcp-platform']
    ? 'packages/h2a/node_modules/@sentropic/mcp-platform'
    : 'node_modules/@sentropic/mcp-platform';
  const platform = lockedPlatformKey.startsWith('packages/')
    ? join(a.packages, lockedPlatformKey.slice('packages/'.length), 'package.json')
    : join(a.prefix, 'lib', lockedPlatformKey, 'package.json');
  assert.equal(json(platform).version, lock[lockedPlatformKey].version);

  // Reproduce a freshly published patch without depending on registry timing.
  writeFileSync(ai, JSON.stringify({ ...json(ai), version: '6.0.999999' }));
  assert.throws(() => a.verify(), /ai@6\.0\.999999.*package-lock\.json/);
});
