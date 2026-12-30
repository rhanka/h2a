// One session at its memory limit must pay alone. Real systemd-oomd, real kills:
// disposable GitHub hosted VM only, never a workstation.
// usage: node scripts/owner-lab/oomd-neighbours.mjs <before|growth|reread>
//   before  growth with the last released settings: an idle session must die (the defect)
//   growth  a child allocates past the limit: only that child dies
//   reread  a child re-reads more files than fit under the limit: no idle session dies
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Requires a disposable GitHub hosted VM');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Self-hosted workstations are forbidden');
const mode = process.argv[2];
assert.ok(['before', 'growth', 'reread'].includes(mode), `unknown case: ${mode}`);

const RELEASED = 'ad75e9d9b70ea69784a75d00f00a6561b286d40b'; // last main with the defect
const LIMIT = 1024 ** 3;
const uid = process.getuid();
const runtimeDir = `/run/user/${uid}`;
const root = mkdtempSync(join(process.env.RUNNER_TEMP, 'oomd-'));
const dist = resolve('packages/h2a-runtime/dist/native-terminal');
const started = Math.floor(Date.now() / 1000);

let entry = join(dist, 'session-scope.js');
if (mode === 'before') {
  const source = name => stripTypeScriptTypes(execFileSync('git',
    ['show', `${RELEASED}:packages/h2a-runtime/src/native-terminal/${name}.ts`], { encoding: 'utf8' }));
  writeFileSync(join(dist, 'host-scope.before.js'), source('host-scope'));
  entry = join(dist, 'session-scope.before.js');
  writeFileSync(entry, source('session-scope').replace('./host-scope.js', './host-scope.before.js'));
}

// Stands for the CLI: holds some memory, writes a beat, may start one heavy child.
writeFileSync(join(root, 'cli.mjs'), `
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const [beat, megabytes, child, ...args] = process.argv.slice(2);
globalThis.held = Buffer.alloc(Number(megabytes) * 1024 ** 2, 1);
let started;
setInterval(() => {
  writeFileSync(beat, String(Date.now()));
  if (started || !child || !existsSync(beat + '.start')) return;
  started = spawn(process.execPath, [child, ...args], { stdio: 'inherit' });
  started.on('exit', (code, signal) => writeFileSync(beat + '.exit', signal ?? String(code)));
}, 250);`);
writeFileSync(join(root, 'growth.mjs'), `
const held = [];
setInterval(() => { if (held.length < 200) held.push(Buffer.alloc(8 * 1024 ** 2, 1)); }, 20);`);
// Anonymous memory cannot leave (no swap), so only the file cache is evicted and read again.
writeFileSync(join(root, 'reread.mjs'), `
import { open } from 'node:fs/promises';
globalThis.held = Buffer.alloc(750 * 1024 ** 2, 1);
await Promise.all(process.argv.slice(2).map(async path => {
  const file = await open(path); const buffer = Buffer.alloc(1024 ** 2);
  for (;;) for (let at = 0; (await file.read(buffer, 0, buffer.length, at)).bytesRead; at += buffer.length);
}));`);

const cgroup = pid => readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('::')[1];
const groups = [];
async function group(name, command, megabytes, heavy = []) {
  const beat = join(root, `${name}.beat`);
  const child = spawn(process.execPath, [...command, join(root, 'cli.mjs'), beat, String(megabytes), ...heavy], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDir}/bus`,
      H2A_NATIVE_SESSION_MEMORY_MAX: String(LIMIT) },
  });
  const deadline = Date.now() + 15_000;
  while (!existsSync(beat)) { assert.ok(Date.now() < deadline && child.exitCode === null, `${name} did not start`); await pause(100); }
  const path = cgroup(child.pid);
  const item = { name, child, beat, path, alive: () => child.exitCode === null && child.signalCode === null };
  groups.push(item);
  return item;
}
const session = (name, preference, megabytes, heavy) => group(name,
  [entry, '--memory-policy=default', '--session-class=human', '--slice=app.slice', `--oom-pref=${preference}`, '--', process.execPath],
  megabytes, heavy);
const setting = (item, file) => readFileSync(join('/sys/fs/cgroup', item.path, file), 'utf8').trim();
const kills = () => execFileSync('sudo', ['journalctl', '-u', 'systemd-oomd', '--since', `@${started}`, '-o', 'cat', '--no-pager'], { encoding: 'utf8' })
  .split('\n').filter(line => /^Killed /.test(line));
const pressure = () => Number(/^full avg10=([\d.]+)/m.exec(
  readFileSync(`/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/memory.pressure`, 'utf8'))[1]);

try {
  const files = [];
  if (mode === 'reread') for (let i = 0; i < 4; i++) {
    files.push(join(root, `data-${i}`));
    execFileSync('dd', ['if=/dev/zero', `of=${files.at(-1)}`, 'bs=1M', 'count=512', 'conv=fsync', 'status=none']);
  }
  // The terminal host is the only group that keeps "avoid".
  const hostEntry = join(root, 'host.mjs');
  writeFileSync(hostEntry, `
import { isolateNativeTerminalHost } from ${JSON.stringify(pathToFileURL(join(dist, 'host-scope.js')).href)};
const moved = await isolateNativeTerminalHost(); if (!moved.isolated) throw Error(moved.reason);
const file = process.argv[2]; process.argv.splice(1, 1); await import(file);`);
  const host = await group('host', [hostEntry], 50);
  const idle = [];
  for (const n of [1, 2, 3]) idle.push(await session(`idle-${n}`, 'none', 200));
  // An old terminal host still asks for "avoid": the new code must ignore it.
  const busy = await session('busy', 'avoid', 50, [join(root, mode === 'reread' ? 'reread.mjs' : 'growth.mjs'), ...files]);
  for (const item of [...idle, busy]) assert.match(item.path, /\/h2a-session-[^/]+\.scope$/);
  assert.match(host.path, /\/h2a-native-[^/]+\.scope$/);
  assert.equal(Number(setting(busy, 'memory.max')), LIMIT);
  assert.equal(setting(busy, 'memory.swap.max'), '0');
  assert.equal(setting(busy, 'memory.high') === 'max', mode !== 'before');

  writeFileSync(`${busy.beat}.start`, '');

  let top = 0;
  const seconds = mode === 'before' ? 150 : 90;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await pause(500)) {
    if (existsSync(`/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/memory.pressure`)) top = Math.max(top, pressure());
    if (mode === 'before' && idle.some(item => !item.alive())) break;
    if (mode === 'reread' && !busy.alive()) break;
  }
  await pause(mode === 'before' ? 1000 : 20_000); // one more oomd round
  const fresh = item => item.alive() && Date.now() - statSync(item.beat).mtimeMs < 5000;
  const exit = `${busy.beat}.exit`;
  const heavyExit = existsSync(exit) ? readFileSync(exit, 'utf8') : 'still running';
  const result = { mode, top, heavyExit, kills: kills(),
    alive: Object.fromEntries(groups.map(item => [item.name, fresh(item)])),
    events: busy.alive() ? setting(busy, 'memory.events').replaceAll('\n', ' ') : 'group closed' };
  console.log(JSON.stringify(result, null, 2));

  assert.ok(result.alive.host, 'the terminal host must live');
  if (mode === 'before') {
    assert.ok(idle.some(item => !item.alive()), 'the released settings must show the defect');
    assert.ok(result.kills.length > 0, 'systemd-oomd must be the killer');
    assert.ok(result.alive.busy, 'the released settings protect the busy session');
  } else {
    for (const item of idle) assert.ok(result.alive[item.name], `${item.name} was killed or stopped answering`);
    assert.ok(result.kills.every(line => line.includes(busy.path)), 'systemd-oomd may only kill the busy session');
  }
  if (mode === 'growth') {
    assert.equal(heavyExit, 'SIGKILL', 'the kernel must stop the child that grew');
    assert.ok(result.alive.busy, 'the CLI must survive its child');
    assert.deepEqual(result.kills, []);
  }
  console.log(`${mode}: ok`);
} finally {
  for (const item of groups) item.child.kill('SIGKILL');
  try { execFileSync('pkill', ['-KILL', '-f', root]); } catch { /* nothing left */ }
  rmSync(root, { recursive: true, force: true });
}
