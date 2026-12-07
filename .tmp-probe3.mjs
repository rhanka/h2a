import { mkdirSync, mkdtempSync, closeSync, openSync, constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createLocalStore, listPresence } from './packages/h2a/dist/index.js';
import { SessionRegistry } from './packages/h2a/dist/runtime/mcp/sessions.js';
import { establishWriterControl, resolveMutationFlock, writerDirectory } from './packages/h2a/dist/runtime/handover/mutation.js';
const delay = ms => new Promise(r => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), 'probe3-'));
createLocalStore({ root });
mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
establishWriterControl(root, join(root, 'state'));
const lockPath = join(writerDirectory(root), '.presence.lock');
closeSync(openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
const tool = resolveMutationFlock();
const script = `
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const [lockPath, tool] = process.argv.slice(1);
  let stopping = false;
  const turn = () => {
    if (stopping) return;
    const fd = fs.openSync(lockPath, 'r+');
    const child = spawn(tool, ['--exclusive', '--nonblock', '3'], { stdio: ['ignore','ignore','ignore',fd], env: {} });
    fs.closeSync(fd);
    child.once('exit', status => {
      if (stopping) return;
      if (status !== 0) return setImmediate(turn);
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} setImmediate(turn); }, 30);
    });
  };
  process.on('SIGTERM', () => { stopping = true; process.exit(0); });
  turn(); process.stdin.resume();
`;
const churn = spawn(process.execPath, ['-e', script, lockPath, tool], { stdio: ['pipe','ignore','ignore'] });
const exited = once(churn, 'exit');
await delay(300);
const reg = new SessionRegistry(root, { heartbeatIntervalMs: 40, expiryMs: 2000, heartbeatLockWaitMs: 10 });
const entry = reg.entries ?? null;
reg.open({ instance: 'claude:p3:111111111111', sessionId: 'sess:p3' });
await delay(100);
const attempts = [];
for (let i = 0; i < 6; i++) {
  const t0 = Date.now();
  try {
    const r = await reg.touchAsync('sess:p3', { nonBlocking: true, waitMs: 10 });
    attempts.push(`ok:${JSON.stringify(!!r)}:${Date.now()-t0}ms`);
  } catch (e) { attempts.push(`err:${e.code}:${Date.now()-t0}ms`); }
  await delay(25);
}
console.log('direct touchAsync:', attempts.join(' '));
churn.kill('SIGTERM'); await Promise.race([exited, delay(3000)]);
reg.closeAll();
console.log('ROOT', root);
