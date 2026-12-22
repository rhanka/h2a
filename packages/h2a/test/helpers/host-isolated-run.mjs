// Compile this checkout into a private consumer; never load an installed h2a.
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { verifySandboxConfinement } from '../../../../scripts/test-sandbox-contract.mjs';
verifySandboxConfinement(process.env);
const repo = resolve(import.meta.dirname, '../../../..');
const ts = createRequire(join(repo, 'package.json'))('typescript');
const lane = fs.mkdtempSync(join(tmpdir(), 'h2a-host-build-'));
const npmCli = (process.env.PATH ?? '').split(':').map(p => join(p, 'npm')).find(p => fs.existsSync(p));
const root = join(lane, 'candidate');
const files = process.argv.slice(2);
if (!files.length || files.some(f => !/^packages\/h2a\/test\/[\w-]+\.test\.js$/.test(f)))
  throw new Error('explicit named h2a test files required');
for (const name of ['home', 'runtime', 'config', 'state', 'cache', 'data', 'tmp', 'bin']) fs.mkdirSync(join(lane, name), { mode: 0o700 });
fs.symlinkSync(process.execPath, join(lane, 'bin/node'));
// `host setup --write` refuses git-tracked configs unless --allow-tracked is
// explicit, and it fail-closes when tracked-ness cannot be verified — so the
// isolated lane must provide git. When git is absent the gate keeps refusing,
// which is the secure default, never a silent pass.
const gitCli = (process.env.PATH ?? '').split(':').map(p => join(p, 'git')).find(p => fs.existsSync(p));
if (gitCli) fs.symlinkSync(fs.realpathSync(gitCli), join(lane, 'bin/git'));
if (files.includes('packages/h2a/test/focus-serve.test.js')) {
  for (const name of ['tar', 'gzip']) fs.symlinkSync('/usr/bin/' + name, join(lane, 'bin', name));
  if (!npmCli) throw new Error('npm required for Focus artifact consumer');
  fs.symlinkSync(fs.realpathSync(npmCli), join(lane, 'bin/npm'));
}
if (files.includes('packages/h2a/test/gateway-host-docs.test.js')) fs.cpSync(join(repo, 'docs'), join(root, 'docs'), { recursive: true });
for (const pkg of ['h2a', 'h2a-runtime', 'track', 'remote-protocol']) {
  const from = join(repo, 'packages', pkg), dest = join(root, 'packages', pkg);
  fs.cpSync(from, dest, { recursive: true, filter: p => !/\/(node_modules|dist)(\/|$)/.test(p) });
  const compile = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, ent.name);
      if (ent.isDirectory()) compile(path);
      else if (!path.endsWith('.d.ts')) {
        const out = path.replace('/src/', '/dist/').replace(/\.ts$/, '.js');
        fs.mkdirSync(resolve(out, '..'), { recursive: true });
        const raw = fs.readFileSync(path, 'utf8');
        fs.writeFileSync(out, path.endsWith('.ts') ? ts.transpileModule(raw, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
        }).outputText : raw);
      }
    }
  };
  compile(join(dest, 'src'));
}
fs.cpSync(join(repo, 'scripts'), join(root, 'scripts'), { recursive: true });
fs.copyFileSync(join(repo, 'package.json'), join(root, 'package.json'));
fs.mkdirSync(join(root, 'node_modules', '@sentropic'), { recursive: true });
for (const name of fs.readdirSync(join(repo, 'node_modules'))) {
  if (name !== '@sentropic') fs.symlinkSync(join(repo, 'node_modules', name), join(root, 'node_modules', name));
}
for (const name of fs.readdirSync(join(repo, 'node_modules', '@sentropic'))) {
  const own = ['h2a', 'h2a-runtime', 'track', 'remote-protocol'].includes(name);
  fs.symlinkSync(own ? join(root, 'packages', name) : join(repo, 'node_modules', '@sentropic', name), join(root, 'node_modules', '@sentropic', name));
}
const env = { ...process.env, HOME: join(lane, 'home'), TMPDIR: join(lane, 'tmp'),
  TMP: join(lane, 'tmp'), TEMP: join(lane, 'tmp'),
  PATH: join(lane, 'bin'),
  HOST_TEST_NPM_CLI: npmCli ? fs.realpathSync(npmCli) : '',
  npm_config_cache: join(lane, 'npm-cache'), npm_config_userconfig: join(lane, 'npmrc'),
  XDG_RUNTIME_DIR: join(lane, 'runtime'), XDG_CONFIG_HOME: join(lane, 'config'),
  XDG_STATE_HOME: join(lane, 'state'), XDG_CACHE_HOME: join(lane, 'cache'),
  XDG_DATA_HOME: join(lane, 'data'), REMOTE_CLI_CONFIG_HOME: join(lane, 'config'),
  H2A_NATIVE_SOCKET: join(lane, 'runtime', 'host.sock'),
  H2A_NATIVE_HOST_LOG: join(lane, 'state', 'native-host.log'),
  H2A_ROOT: join(lane, 'state', 'bus'), IDLOCK_LANE: lane,
  VIBE_HOME: '', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '',
  NODE_OPTIONS: '--import ' + join(repo, 'packages/h2a/test/helpers/identity-isolation-guard.mjs') };
const d16Preload = join(repo, 'packages/h2a/test/helpers/native-isolation.js');
// Same order as scripts/run-node-tests.mjs. The seams come from the candidate
// compiled above, never from the checkout or an installed h2a.
const seamsPreload = join(root, 'packages/h2a/test/helpers/cm-injections-preload.js');
const result = spawnSync(process.execPath, ['--import', d16Preload, '--import', seamsPreload, '--test', ...files], { cwd: root, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
fs.writeFileSync(join(lane, 'tests.tap'), result.stdout + result.stderr);
process.stdout.write(`LANE=${lane}\n${result.stdout}${result.stderr}`);
process.exitCode = result.status ?? 1;
