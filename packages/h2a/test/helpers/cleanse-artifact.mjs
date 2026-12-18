// L0's candidate is prepared, prepacked and installed before product probes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const repo = resolve(import.meta.dirname, '../../../..');
const names = ['focus', 'track', 'h2a-runtime', 'h2a', 'h2a-cli'];
export const json = path => JSON.parse(readFileSync(path, 'utf8'));
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function isolatedEnv(root) {
  const env = {
    PATH: [join(root, 'bin'), join(root, 'prefix/bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: join(root, 'home'), TMPDIR: root, TMP: root, TEMP: root,
    XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'),
    XDG_RUNTIME_DIR: join(root, 'runtime'), REMOTE_CLI_CONFIG_HOME: join(root, 'home'),
    H2A_ROOT: join(root, 'store'), H2A_MCP_CENTRAL: 'off',
    H2A_NATIVE_SOCKET: '',
    ...(process.env.H2A_TEST_QUALIFICATION_ROOT ? { H2A_TEST_QUALIFICATION_ROOT: process.env.H2A_TEST_QUALIFICATION_ROOT } : {}),
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(root, 'no-bus'),
    npm_config_prefix: join(root, 'prefix'), npm_config_cache: join(root, 'npm-cache'),
    npm_config_userconfig: join(root, 'npmrc'), npm_config_globalconfig: join(root, 'global-npmrc'),
    npm_config_update_notifier: 'false',
    npm_config_foreground_scripts: 'true',
  };
  for (const key of ['HOME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
    'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'H2A_ROOT', 'npm_config_prefix', 'npm_config_cache']) {
    mkdirSync(env[key], { recursive: true, mode: 0o700 });
  }
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(env.npm_config_userconfig, '');
  writeFileSync(env.npm_config_globalconfig, '');
  return env;
}

export function run(bin, args, cwd, env) {
  const r = spawnSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 ** 2 });
  assert.equal(r.error, undefined, `${bin}: ${r.error?.message}`);
  assert.equal(r.status, 0, `${bin} ${args.join(' ')}: ${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

// Mirror the release snapshot approach in the private global prefix. Keep the
// lock's hoisting and nested versions, substituting only the packed workspaces.
function stageDependencies(lock, prefix) {
  const seen = new Set();
  function visit(key) {
    if (seen.has(key)) return;
    seen.add(key);
    const pkg = lock[key];
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
      let parent = key;
      while (parent && !lock[join(parent, 'node_modules', name)]) {
        const i = parent.lastIndexOf('/node_modules/');
        parent = i < 0 ? '' : parent.slice(0, i);
      }
      const path = join(parent, 'node_modules', name);
      const dep = lock[path];
      if (dep?.link) {
        assert.ok(names.includes(basename(dep.resolved)), 'unpacked workspace: ' + name);
        continue;
      }
      const source = join(repo, path);
      if (!dep || !existsSync(join(source, 'package.json'))) {
        assert.ok(pkg.optionalDependencies?.[name] || pkg.peerDependenciesMeta?.[name]?.optional,
          key + ': missing locked dependency ' + name);
        continue;
      }
      if (seen.has(path)) continue;
      assert.equal(json(join(source, 'package.json')).version, dep.version, path + ' differs from package-lock.json');
      const dest = path.replace(/^packages\/([^/]+)\//, 'node_modules/@sentropic/$1/');
      cpSync(source, join(prefix, 'lib', dest), { recursive: true,
        filter: file => basename(file) !== 'node_modules' && !file.endsWith('.py') });
      visit(path);
    }
  }
  for (const name of names) visit('packages/' + name);
}

function verifyDependencies(dir, lock, parent = '') {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const children = entry.startsWith('@') ? readdirSync(join(dir, entry)).map(n => join(entry, n)) : [entry];
    for (const name of children) {
      const path = join(dir, name);
      const key = join(parent, 'node_modules', name);
      const dep = lock[key];
      if (!dep?.link) {
        const { version } = json(join(path, 'package.json'));
        assert.equal(version, dep?.version, name + '@' + version + ' differs from package-lock.json at ' + key);
      }
      verifyDependencies(join(path, 'node_modules'), lock, dep?.link ? dep.resolved : key);
    }
  }
}

export function candidate(t) {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== '/tmp', 'Supply a private TMPDIR');
  const root = mkdtempSync(join(tmpdir(), 'c-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  const env = isolatedEnv(root);
  const source = join(root, 'source');
  mkdirSync(source);
  for (const path of ['packages', 'apps/focus', 'scripts', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.base.json']) {
    cpSync(join(repo, path), join(source, path), { recursive: true,
      filter: p => !p.split('/').some(part => ['node_modules', '.git', '.svelte-kit'].includes(part)) });
  }
  // Build tools only. Installed product resolution is verified separately.
  symlinkSync(join(repo, 'node_modules'), join(source, 'node_modules'), 'dir');
  // npm test builds first; targeted execution has the same prerequisite.
  for (const name of names) assert.ok(existsSync(join(source, 'packages', name, 'dist/index.js')), `${name}: build first`);
  const rawVersion = json(join(source, 'packages/h2a/package.json')).version;
  const stable = rawVersion.split('-')[0];
  assert.match(stable, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, `expected SemVer base without RC suffix, got ${rawVersion}`);
  const version = `${stable}-rc.999`;
  const prepared = run(process.execPath, ['scripts/release-candidate.mjs', 'prepare'], source,
    { ...env, GITHUB_ACTIONS: 'true', GITHUB_REF: `refs/tags/v${version}`, GITHUB_ENV: join(root, 'github-env') });
  assert.equal(json(join(source, 'packages/h2a/package.json')).version, version);
  const tarballs = join(root, 'tarballs');
  mkdirSync(tarballs);
  const artifacts = names.map(name => {
    // The lab packs a local install candidate, never a publication: skip the
    // closed-payload prepack gate (covered by the mh-l1/mh-l6 and candidate
    // suites), mirroring the other workspace pack fixtures.
    run('npm', ['pack', '--ignore-scripts', '--workspace', `@sentropic/${name}`, '--pack-destination', tarballs], source, env);
    // npm versions differ in whether lifecycle stdout precedes --json output.
    // Observe the actual artifact rather than parsing that mixed stream.
    const version = json(join(source, 'packages', name, 'package.json')).version;
    const path = join(tarballs, `sentropic-${name}-${version}.tgz`);
    assert.ok(existsSync(path), `${name}: npm pack must produce the expected candidate`);
    return { name, path, sha256: hash(readFileSync(path)) };
  });
  const prefix = env.npm_config_prefix;
  const packages = join(prefix, 'lib/node_modules/@sentropic');
  const lock = json(join(source, 'package-lock.json')).packages;
  function install() {
    for (const { name, path } of artifacts) {
      const dest = join(packages, name);
      mkdirSync(dest, { recursive: true });
      run('tar', ['-xzf', path, '--strip-components=1', '-C', dest], root, env);
    }
    stageDependencies(lock, prefix);
    // Run npm's bin linking and lifecycle only for the five RCs. Dependencies
    // (including native addons) were already built by the workspace install.
    return run('npm', ['rebuild', '-g', '--offline', '--prefix', prefix, ...names.map(n => '@sentropic/' + n)], root, env);
  }
  function verify() {
    verifyDependencies(dirname(packages), lock);
    for (const { name, path, sha256 } of artifacts) {
      assert.equal(hash(readFileSync(path)), sha256, 'candidate tarball bytes must not change');
      const installed = realpathSync(join(packages, name));
      assert.ok(installed.startsWith(realpathSync(prefix) + '/'), 'candidate must resolve inside its prefix');
      assert.equal(json(join(installed, 'package.json')).version, json(join(source, 'packages', name, 'package.json')).version);
    }
  }
  return { root, env, source, version, prefix, packages, artifacts, install, verify, prepared,
    cli: join(packages, 'h2a/dist/bin.js'), runtime: join(packages, 'h2a-runtime/dist') };
}
