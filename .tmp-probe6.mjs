import { mkdirSync, mkdtempSync, closeSync, openSync, constants, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createLocalStore } from './packages/h2a/dist/index.js';
import { establishWriterControl, writerDirectory, resolveMutationFlock } from './packages/h2a/dist/runtime/handover/mutation.js';
import { writePresenceAsync, updatePresenceAsync } from './packages/h2a/dist/runtime/local-files/presence.js';
const delay = ms => new Promise(r => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), 'probe6-'));
createLocalStore({ root });
mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
establishWriterControl(root, join(root, 'state'));
const lockPath = join(writerDirectory(root), '.presence.lock');
closeSync(openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
await writePresenceAsync(root, { instance: 'claude:p6:111111111111', sessionId: 'sess:p6', pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), state: 'live', interests: { scopes: [], negotiations: [] }, subscribedTopics: [] });
const tool = resolveMutationFlock();
// continuous churn in child, turns of 30ms
const script = `
  const fs = require('node:fs'); const { spawn } = require('node:child_process');
  const [lockPath, tool] = process.argv.slice(1); let stopping = false;
  const turn = () => { if (stopping) return;
    const fd = fs.openSync(lockPath, 'r+');
    const c = spawn(tool, ['--exclusive','--nonblock','3'], { stdio: ['ignore','ignore','ignore',fd], env: {} });
    fs.closeSync(fd);
    c.once('exit', s => { if (stopping) return; if (s !== 0) return setImmediate(turn);
      setTimeout(() => { try { c.kill('SIGKILL'); } catch {} setImmediate(turn); }, 30); }); };
  process.on('SIGTERM', () => { stopping = true; process.exit(0); }); turn(); process.stdin.resume();
`;
const churn = spawn(process.execPath, ['-e', script, lockPath, tool], { stdio: ['pipe','ignore','ignore'] });
const exited = once(churn, 'exit');
await delay(400);
const out = [];
for (let i = 0; i < 8; i++) {
  const t0 = performance.now();
  try { await updatePresenceAsync(root, 'sess:p6', { heartbeatAt: new Date().toISOString() }, { nonBlocking: true, waitMs: 10 }); out.push(`ok:${Math.round(performance.now()-t0)}ms`); }
  catch (e) { out.push(`REFUSED:${Math.round(performance.now()-t0)}ms`); }
  await delay(15);
}
console.log(out.join(' '));
churn.kill('SIGTERM'); await Promise.race([exited, delay(2000)]);
