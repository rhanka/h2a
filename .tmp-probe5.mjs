import { mkdirSync, mkdtempSync, closeSync, openSync, constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { resolveMutationFlock, writerDirectory, establishWriterControl } from './packages/h2a/dist/runtime/handover/mutation.js';
import { createLocalStore } from './packages/h2a/dist/index.js';
const delay = ms => new Promise(r => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), 'probe5-'));
createLocalStore({ root });
mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
establishWriterControl(root, join(root, 'state'));
const lockPath = join(writerDirectory(root), '.presence.lock');
closeSync(openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
const tool = resolveMutationFlock();
// holder for 400ms
const holdScript = `
const fs = require('node:fs'); const { spawn } = require('node:child_process');
const fd = fs.openSync(process.argv[1], 'r+');
const c = spawn(process.argv[2], ['--exclusive', '--nonblock', '3'], { stdio: ['ignore','ignore','ignore',fd], env: {} });
setTimeout(() => { c.kill('SIGKILL'); }, 400);
`;
const holder = spawn(process.execPath, ['-e', holdScript, lockPath, tool], { stdio: 'ignore' });
await delay(120);
const results = [];
for (const timeout of ['0.050', '0.3', '0.200', '0.100']) {
  const t0 = Date.now();
  await new Promise(res => {
    const fd = openSync(lockPath, 'r+');
    const c = spawn(tool, ['--exclusive', '--timeout', timeout, '3'], { stdio: ['ignore', 'ignore', 'pipe', fd], env: {} });
    let err = ''; c.stderr.on('data', d => err += d);
    c.once('exit', status => { results.push(`${timeout} -> ${status} ${Date.now()-t0}ms ${err.trim()}`); closeSync(fd); res(); });
  });
}
console.log(results.join('\n'));
await once(holder, 'exit');
