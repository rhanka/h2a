// A failed native build of a dependency reached only through an
// optionalDependencies edge must not fail a global install of the closed
// payload (windows-latest: tree-sitter-lua under @sentropic/engram has no win32
// prebuild and node-gyp finds no Visual Studio). The planner keeps that edge
// optional in the bundled metadata and in npm-shrinkwrap; real npm then drops
// the failed module instead of failing the whole install.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { closedShrinkwrap, requiredPaths } from '../../../scripts/mh-l1-package-prototype.mjs';

// Fictitious engram-like closure: lib -> native (optional), native -> helper,
// root -> shared, lib -> shared (required).
function plan({ optional }) {
  const records = new Map([
    ['', { name: 'fx-root', version: '1.0.0', dependencies: { 'fx-lib': '1.0.0' } }],
    ['node_modules/fx-lib', { name: 'fx-lib', version: '1.0.0', dependencies: { 'fx-native': '1.0.0', 'fx-shared': '1.0.0' },
      ...(optional && { optionalDependencies: { 'fx-native': '1.0.0' } }) }],
    ['node_modules/fx-native', { name: 'fx-native', version: '1.0.0', dependencies: { 'fx-helper': '1.0.0' } }],
    ['node_modules/fx-helper', { name: 'fx-helper', version: '1.0.0', dependencies: {} }],
    ['node_modules/fx-shared', { name: 'fx-shared', version: '1.0.0', dependencies: {} }],
  ]);
  const top = new Map(['fx-helper', 'fx-lib', 'fx-native', 'fx-shared'].map(name => [name, `node_modules/${name}`]));
  const pkg = { ...records.get(''), bin: { 'fx-root': 'bin.js' },
    dependencies: Object.fromEntries([...top.keys()].map(name => [name, '1.0.0'])), bundleDependencies: [...top.keys()] };
  const lock = closedShrinkwrap(pkg, records, top, ['']);
  return { records, pkg, lock };
}

test('only slots reached exclusively through optional edges are optional', () => {
  const { records, pkg, lock } = plan({ optional: true });
  assert.deepEqual([...requiredPaths(records, [''])].sort(), ['', 'node_modules/fx-lib', 'node_modules/fx-shared']);
  assert.deepEqual(pkg.optionalDependencies, { 'fx-helper': '1.0.0', 'fx-native': '1.0.0' });
  assert.deepEqual(lock.packages[''].optionalDependencies, pkg.optionalDependencies);
  assert.equal(lock.packages['node_modules/fx-native'].optional, true);
  assert.equal(lock.packages['node_modules/fx-helper'].optional, true);
  assert.equal(lock.packages['node_modules/fx-shared'].optional, undefined);
  assert.deepEqual(lock.packages['node_modules/fx-lib'].optionalDependencies, { 'fx-native': '1.0.0' });
  // A required edge anywhere keeps the slot required.
  const both = plan({ optional: true });
  both.records.get('').dependencies['fx-native'] = '1.0.0';
  assert.ok(requiredPaths(both.records, ['']).has('node_modules/fx-native'));
  const none = plan({ optional: false });
  assert.equal(none.pkg.optionalDependencies, undefined);
  assert.equal(Object.values(none.lock.packages).some(entry => entry.optional), false);
});

function install(t, { optional }) {
  const base = fs.mkdtempSync(join(tmpdir(), 'payload-optional-native-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { records, pkg, lock } = plan({ optional });
  const write = (path, value) => {
    fs.mkdirSync(join(base, 'pkg', path, '..'), { recursive: true });
    fs.writeFileSync(join(base, 'pkg', path), typeof value === 'string' ? value : JSON.stringify(value));
  };
  write('package.json', pkg); write('npm-shrinkwrap.json', lock);
  write('bin.js', '#!/usr/bin/env node\nconsole.log("ok");\n');
  for (const [path, info] of records) if (path) {
    // The failing install script stands in for the node-gyp fallback on Windows.
    write(`${path}/package.json`, info.name === 'fx-native' ? { ...info, scripts: { install: 'exit 1' } } : info);
  }
  const env = { ...process.env, npm_config_cache: join(base, 'cache'), npm_config_userconfig: join(base, 'npmrc'),
    npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };
  const packed = spawnSync('npm', ['pack', '--pack-destination', base], { cwd: join(base, 'pkg'), env, encoding: 'utf8', timeout: 60000 });
  assert.equal(packed.status, 0, packed.stderr);
  const result = spawnSync('npm', ['install', '-g', '--prefix', join(base, 'prefix'), '--offline', join(base, 'fx-root-1.0.0.tgz')],
    { env, encoding: 'utf8', timeout: 60000 });
  const modules = join(base, 'prefix', process.platform === 'win32' ? '' : 'lib', 'node_modules', 'fx-root', 'node_modules');
  return { status: result.status, stderr: result.stderr, present: fs.existsSync(modules) ? fs.readdirSync(modules).sort() : [] };
}

test('real npm global install drops a failed optional bundled build instead of failing', t => {
  const kept = install(t, { optional: true });
  assert.equal(kept.status, 0, kept.stderr);
  assert.ok(!kept.present.includes('fx-native'), 'the failed optional module is removed');
  assert.ok(kept.present.includes('fx-lib') && kept.present.includes('fx-shared'), 'required modules stay installed');
});

test('negative control: the same failure on a required edge fails the install', t => {
  const failed = install(t, { optional: false });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /fx-native/);
});
