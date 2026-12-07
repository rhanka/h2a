import { mkdirSync, mkdtempSync, closeSync, openSync, constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createLocalStore } from './packages/h2a/dist/index.js';
import { establishWriterControl, resolveMutationFlock, writerDirectory } from './packages/h2a/dist/runtime/handover/mutation.js';
import { updatePresenceAsync, writePresenceAsync } from './packages/h2a/dist/runtime/local-files/presence.js';
import { readFileSync, readdirSync } from 'node:fs';
const delay = ms => new Promise(r => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), 'probe4-'));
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
// write a presence row synchronously first
const now = new Date().toISOString();
const session = { instance: 'claude:p4:111111111111', sessionId: 'sess:p4', pid: process.pid, startedAt: now, heartbeatAt: now, state: 'live', interests: { scopes: [], negotiations: [] }, subscribedTopics: [] };
await writePresenceAsync(root, session).then(() => {}, e => console.log('write err', e.code));
const attempts = [];
for (let i = 0; i < 6; i++) {
  const t0 = Date.now();
  try {
    await updatePresenceAsync(root, 'sess:p4', { heartbeatAt: new Date().toISOString() }, { nonBlocking: true, waitMs: 10, onLockAttempt: (l, r) => attempts.push(`[${l}:${r}]`) });
    attempts.push(`ok(${Date.now()-t0}ms)`);
  } catch (e) { attempts.push(`err:${e.code}(${Date.now()-t0}ms)`); }
  await delay(25);
}
console.log(attempts.join(' '));
console.log('presence dir:', readdirSync(join(root, 'presence')));
churn.kill('SIGTERM'); await Promise.race([exited, delay(3000)]);
