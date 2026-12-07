import { spawn } from 'node:child_process';
import { closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { once } from 'node:events';
import { dirname } from 'node:path';

/**
 * Hold or churn a writer lock from a separate process (distinct OFD).
 * `flock --exclusive --nonblock 3` locks the inherited OFD and exits right away;
 * the lock stays held only while the holder keeps its own fd open, and releases
 * when that fd is closed. `env: {}` matches production (avoids locale issues).
 */
export function ensurePrivateLock(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
}

const HOLDER_SCRIPT = `
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const [lockPath, tool] = process.argv.slice(1);
  let fd;
  const release = () => {
    if (fd === undefined) return;
    const closing = fd; fd = undefined;
    fs.closeSync(closing);
    process.send?.({ released: true });
  };
  fd = fs.openSync(lockPath, 'r+');
  const c = spawn(tool, ['--exclusive', '--timeout', '5', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
  c.once('error', () => { release(); process.exit(1); });
  c.once('exit', status => {
    if (fd === undefined) return;
    if (status !== 0) { release(); process.exit(1); }
    process.send?.({ held: true });
  });
  process.on('message', m => { if (m === 'release') { release(); process.exit(0); } });
  process.on('SIGTERM', () => { release(); process.exit(0); });
  process.stdin.resume();
`;

export async function holdWriterLock(path, { tool }) {
  ensurePrivateLock(path);
  const child = spawn(process.execPath, ['-e', HOLDER_SCRIPT, path, tool],
    { stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
  const messages = [];
  const waiters = [];
  child.on('message', m => { messages.push(m); for (const w of waiters.splice(0)) w(); });
  const exited = once(child, 'exit');
  child.once('exit', () => { for (const w of waiters.splice(0)) w(); });
  const next = async pred => {
    for (;;) {
      const hit = messages.find(pred);
      if (hit) return hit;
      if (child.exitCode !== null) throw new Error('writer lock holder exited');
      await new Promise(resolve => { waiters.push(resolve); });
    }
  };
  await next(m => m.held);
  const release = async () => {
    if (child.exitCode !== null) return;
    try { child.send('release'); } catch { /* gone */ }
    await Promise.race([exited, new Promise(r => setTimeout(r, 3000)).then(() => child.kill('SIGKILL'))]);
    try { child.stdin.end(); } catch { /* closed */ }
  };
  return { child, release, exited };
}

const CHURNER_SCRIPT = `
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const [lockPath, tool, holdMs, gapMs] = process.argv.slice(1);
  let fd, stopping = false;
  const closeFd = () => { if (fd !== undefined) { const c = fd; fd = undefined; fs.closeSync(c); } };
  const turn = () => {
    if (stopping || fd !== undefined) return;
    fd = fs.openSync(lockPath, 'r+');
    const c = spawn(tool, ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
    c.once('error', () => { closeFd(); if (!stopping) setTimeout(turn, Number(gapMs)); });
    c.once('exit', status => {
      if (stopping) return closeFd();
      if (status !== 0) { closeFd(); return setTimeout(turn, Number(gapMs)); }
      setTimeout(() => { closeFd(); if (!stopping) setTimeout(turn, Number(gapMs)); }, Number(holdMs));
    });
  };
  process.on('SIGTERM', () => { stopping = true; closeFd(); process.exit(0); });
  turn();
  process.stdin.resume();
`;

export async function churnWriterLock(path, { tool, holdMs = 100, gapMs = 25 } = {}) {
  ensurePrivateLock(path);
  const child = spawn(process.execPath, ['-e', CHURNER_SCRIPT, path, tool, String(holdMs), String(gapMs)],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode !== null) return;
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await Promise.race([exited, new Promise(r => setTimeout(r, 3000)).then(() => child.kill('SIGKILL'))]);
    try { child.stdin.end(); } catch { /* closed */ }
  };
  return { child, stop };
}
