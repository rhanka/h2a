import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, closeSync, openSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { resolveMutationFlock } from './packages/h2a/dist/runtime/handover/mutation.js';

const dir = mkdtempSync(join(tmpdir(), 'churn-'));
const lockPath = join(dir, '.presence.lock');
closeSync(openSync(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600));
const tool = resolveMutationFlock();
console.log('tool', tool);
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
      process.send({ event: 'turn', status, pid: child.pid });
      if (stopping) return;
      if (status !== 0) return setImmediate(turn);
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} setImmediate(turn); }, 30);
    });
  };
  process.on('SIGTERM', () => { stopping = true; for (const c of live) { try { c.kill('SIGKILL'); } catch {} } process.exit(0); });
  turn();
  process.stdin.resume();
`;
const churn = spawn(process.execPath, ['-e', script, lockPath, tool], { stdio: ['pipe','ignore','ignore','ipc'] });
const events = [];
churn.on('message', m => events.push(m));
await new Promise(r => setTimeout(r, 800));
churn.kill('SIGTERM');
await once(churn, 'exit');
console.log('turns', events.length, 'statuses', JSON.stringify(events.slice(0,8)));
rmSync(dir, { recursive: true, force: true });
