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
  const platform = join(a.packages, 'h2a/node_modules/@sentropic/mcp-platform/package.json');
  const lockedPlatform = lock['packages/h2a/node_modules/@sentropic/mcp-platform'] ?? lock['node_modules/@sentropic/mcp-platform'];
  assert.equal(json(platform).version, lockedPlatform.version);

  // Reproduce a freshly published patch without depending on registry timing.
  writeFileSync(ai, JSON.stringify({ ...json(ai), version: '6.0.999999' }));
  assert.throws(() => a.verify(), /ai@6\.0\.999999.*package-lock\.json/);
});
