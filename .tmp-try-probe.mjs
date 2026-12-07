import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, closeSync, openSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { mutationLockAsync, resolveMutationFlock } from './packages/h2a/dist/runtime/handover/mutation.js';

const delay = ms => new Promise(r => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'try-'));
const lockPath = join(dir, '.presence.lock');
closeSync(openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
const tool = resolveMutationFlock();
const script = `
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const [lockPath, tool] = process.argv.slice(1);
  const live = new Set();
  let stopping = false;
  const turn = () => {
    if (stopping) return;
    const fd = fs.openSync(lockPath, 'r+');
    const child = spawn(tool, ['--exclusive', '--nonblock', '3'], { stdio: ['ignore','ignore','ignore',fd], env: {} });
    fs.closeSync(fd);
    live.add(child);
    child.once('exit', status => {
      live.delete(child);
      if (stopping) return;
      if (status !== 0) return setImmediate(turn);
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} setImmediate(turn); }, 30);
    });
  };
  process.on('SIGTERM', () => { stopping = true; for (const c of live) { try { c.kill('SIGKILL'); } catch {} } process.exit(0); });
  turn();
  process.stdin.resume();
`;
const churn = spawn(process.execPath, ['-e', script, lockPath, tool], { stdio: ['pipe','ignore','ignore'] });
const exited = once(churn, 'exit');
const results = [];
for (let i = 0; i < 30; i++) {
  const t0 = Date.now();
  try {
    const h = await mutationLockAsync(dir, () => 1, { lockFile: '.presence.lock', nonBlocking: true, waitMs: 10, onLockAttempt: (l, r) => results.push(`${l}:${r}`) });
    h.release(); results.push(`ok(${Date.now()-t0}ms)`);
  } catch (e) { results.push(`refused(${Date.now()-t0}ms)`); }
  await delay(20);
}
console.log(results.join(' '));
churn.kill('SIGTERM');
await Promise.race([exited, delay(3000)]);
rmSync(dir, { recursive: true, force: true });
