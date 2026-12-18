import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { candidate, json, run } from './helpers/cleanse-artifact.mjs';

test('L0 candidate rejects a transitive version absent from package-lock.json', t => {
  const a = candidate(t);
  const lock = json(join(a.source, 'package-lock.json')).packages;
  // Reproduce a freshly published patch without depending on registry timing.
  for (const { name, path } of a.artifacts) {
    const dest = join(a.packages, name);
    mkdirSync(dest, { recursive: true });
    run('tar', ['-xzf', path, '--strip-components=1', '-C', dest], a.root, a.env);
  }
  const ai = join(a.packages, 'h2a/node_modules/@sentropic/engram/node_modules/ai');
  mkdirSync(ai, { recursive: true });
  const setVersion = version => writeFileSync(join(ai, 'package.json'), JSON.stringify({ name: 'ai', version }));
  setVersion(lock['node_modules/ai'].version);
  a.verify();
  setVersion('6.0.999999');
  assert.throws(() => a.verify(), /ai@6\.0\.999999.*package-lock\.json/);

  const tar = a.artifacts.find(a => a.name === 'h2a').path;
  const { packages } = JSON.parse(run('tar', ['-xOf', tar, 'package/npm-shrinkwrap.json'], a.root, a.env));
  assert.deepEqual(packages['node_modules/ai'], lock['node_modules/ai']);
  assert.deepEqual(packages['node_modules/@sentropic/mcp-platform'], lock['packages/h2a/node_modules/@sentropic/mcp-platform']);
});
