import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createLocalStore, listPresence } from './packages/h2a/dist/index.js';
import { SessionRegistry } from './packages/h2a/dist/runtime/mcp/sessions.js';
import { establishWriterControl, resolveMutationFlock, writerDirectory } from './packages/h2a/dist/runtime/handover/mutation.js';

const delay = ms => new Promise(r => setTimeout(r, ms));
const TICK_MS = 40, EXPIRY_MS = 2000, LOCK_WAIT_MS = 10, HOLD = 30;
const root = mkdtempSync(join(tmpdir(), 'probe-'));
createLocalStore({ root });
mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
establishWriterControl(root, join(root, 'state'));
const lockPath = join(writerDirectory(root), '.presence.lock');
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
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} setImmediate(turn); }, ${HOLD});
    });
  };
  process.on('SIGTERM', () => { stopping = true; for (const c of live) { try { c.kill('SIGKILL'); } catch {} } process.exit(0); });
  turn();
  process.stdin.resume();
`;
const waitFor = ms => new Promise(r => setTimeout(r, ms));
const churn = spawn(process.execPath, ['-e', script, lockPath, resolveMutationFlock()], { stdio: ['pipe','ignore','ignore'] });
const exited = once(churn, 'exit');
const stop = async () => { try { churn.kill('SIGTERM'); } catch {} await Promise.race([exited, waitFor(3000)]); };

// probe external attempt: does a bounded wait of 10ms succeed during churn?
const touches = []; const reports = [];
const reg = new SessionRegistry(root, { heartbeatIntervalMs: TICK_MS, expiryMs: EXPIRY_MS, heartbeatLockWaitMs: LOCK_WAIT_MS,
  touchAttempted: a => touches.push({ at: Date.now(), ...a }), onHeartbeatError: r => reports.push({ at: Date.now(), ...r }) });
reg.open({ instance: 'claude:probe:111111111111', sessionId: 'sess:probe' });
await waitFor(TICK_MS * 15);
await stop();
const stopAt = Date.now();
await waitFor(TICK_MS * 8);
console.log('windows during churn:', reports.length, 'suppressed:', reports.reduce((s,r)=>s+(r.suppressed??1),0));
const rel = touches.map(t => `${t.at - stopAt}:${t.ok ? 'ok' : 'fail'}`);
console.log('touches rel stopAt:', rel.join(' '));
console.log('presence age:', Date.now() - Date.parse(listPresence(root)[0].heartbeatAt));
reg.closeAll();
rmSync(root, { recursive: true, force: true });
