import { mkdirSync, mkdtempSync, rmSync, closeSync, openSync, constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createLocalStore, listPresence } from './packages/h2a/dist/index.js';
import { SessionRegistry } from './packages/h2a/dist/runtime/mcp/sessions.js';
import { establishWriterControl, resolveMutationFlock, writerDirectory } from './packages/h2a/dist/runtime/handover/mutation.js';
import { updatePresenceAsync } from './packages/h2a/dist/runtime/local-files/presence.js';
const delay = ms => new Promise(r => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), 'probe2-'));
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
console.log('writerDir', writerDirectory(root));
console.log('lock exists', closeSync, openSync ? 'yes' : '');
// direct updatePresenceAsync attempts
const direct = [];
for (let i = 0; i < 4; i++) {
  try { await updatePresenceAsync(root, 'sess:direct', { state: 'live' }, { nonBlocking: true, waitMs: 10, onLockAttempt: (l,r) => direct.push(`${l}:${r}`) }); direct.push('ok'); }
  catch (e) { direct.push(`ERR:${e.code ?? e.message}`); }
  await delay(20);
}
console.log('direct:', direct.join(' '));
const touches = []; const reports = [];
const reg = new SessionRegistry(root, { heartbeatIntervalMs: 40, expiryMs: 2000, heartbeatLockWaitMs: 10, touchAttempted: a => touches.push(a), onHeartbeatError: r => reports.push(r) });
reg.open({ instance: 'claude:p2:111111111111', sessionId: 'sess:p2' });
await delay(300);
console.log('touches', JSON.stringify(touches.slice(0,6)), 'reports', reports.length);
churn.kill('SIGTERM'); await Promise.race([exited, delay(3000)]);
reg.closeAll();
console.log("ROOT", root);
