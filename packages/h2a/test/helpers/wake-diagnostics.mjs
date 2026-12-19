// Fixture diagnostics for pty-native-wake-ownership (test-only).
// Every export is best effort: it never throws, never replaces the error it
// records, and bounds what it reads and emits. All diagnostic I/O goes through
// fs.promises (never synchronous on the observed event loop) and its failure is
// ignored. A failed or stalled collection degrades to a fixed fallback string.
import assert from "node:assert/strict";
import { promises as nodeFsp } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const LIMITS = Object.freeze({
  entryChars: 1024, // one formatted value (error stack, presence row)
  fileBytes: 2048, // bytes read from any one diagnostic file
  files: 12, // per-role diagnostic file operations per collection
  maxPid: 2 ** 31 - 1, // largest value handed to the signal-zero probe
  pendingRecords: 8, // tick-error records waiting on the first size check
  rows: 16, // presence files read (each capped at fileBytes)
  tickErrorBytes: 4096, // UTF-8 size cap of a <role>.tick-error log
  timeoutMs: 3000, // wall bound of one collection
  totalChars: 8192, // whole context appended to a barrier failure
});
export const UNAVAILABLE = "\ncontext: unavailable";
const TIMEOUT = Symbol("timeout");
const ignore = () => {};
const cap = (text, max) => text.length > max ? text.slice(0, max) + "...[truncated]" : text;

// Format any thrown value without letting a hostile getter or toString escape.
export function describe(value, max = LIMITS.entryChars) {
  try {
    let text;
    try { text = value?.stack; } catch { text = undefined; }
    if (typeof text !== "string") text = String(value);
    return cap(text, max);
  } catch { return "<unformattable>"; }
}

// Fire-and-forget: the write starts on a later microtask, its failure is ignored.
export function writePidLater(path, pid, { fsp = nodeFsp } = {}) {
  Promise.resolve().then(() => fsp.writeFile(path, String(pid))).catch(ignore);
}

// Fire-and-forget, capped in UTF-8 bytes. The existing size is read once per
// path (async); later records reserve their bytes synchronously, so concurrent
// records cannot exceed the cap. While that first size check is pending, at
// most LIMITS.pendingRecords records wait; further ones are dropped.
const logs = new Map();
export function recordTickErrorLater(path, error, { fsp = nodeFsp } = {}) {
  Promise.resolve().then(() => {
    let log = logs.get(path);
    if (!log) {
      log = { used: LIMITS.tickErrorBytes, pending: 0 };
      log.ready = Promise.resolve().then(() => fsp.stat(path))
        .then(stat => Number(stat?.size) || 0, () => 0)
        .then(size => { log.used = size; });
      logs.set(path, log);
    }
    if (log.pending >= LIMITS.pendingRecords) return;
    log.pending += 1;
    return log.ready.then(() => {
      const room = LIMITS.tickErrorBytes - log.used;
      if (room <= 0) return;
      const bytes = Buffer.from(describe(error) + "\n").subarray(0, room);
      log.used += bytes.length;
      return fsp.appendFile(path, bytes);
    }).finally(() => { log.pending -= 1; });
  }).catch(ignore);
}

// Call fn; on throw, schedule the record and rethrow the exact original value.
export function applyRecordingErrors(fn, self, args, path, deps) {
  try {
    return fn.apply(self, args);
  } catch (error) {
    recordTickErrorLater(path, error, deps);
    throw error;
  }
}

// Resolve to "\n<context>" within timeoutMs, capped at maxChars. Never rejects.
export async function boundedContext(start, { timeoutMs = LIMITS.timeoutMs, maxChars = LIMITS.totalChars } = {}) {
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, TIMEOUT); });
    const value = await Promise.race([Promise.resolve().then(start), timeout]);
    if (value === TIMEOUT) return "\ncontext: timed out after " + timeoutMs + " ms";
    if (value === "") return "";
    return typeof value === "string" ? "\n" + cap(value, maxChars) : UNAVAILABLE;
  } catch { return UNAVAILABLE; } finally { clearTimeout(timer); }
}

// The barrier poll of pty-native-wake-ownership: unchanged predicate, 20 ms
// poll and deadline. Only after the deadline, the bounded context is appended
// to the failure message; it cannot make the barrier pass.
export async function pollBarrier(label, read, timeout, { phase = ignore, context, contextTimeoutMs } = {}) {
  const started = Date.now();
  const end = started + timeout;
  do {
    const value = await read();
    if (value) {
      phase(label, started);
      return value;
    }
    await delay(20);
  } while (Date.now() < end);
  phase(label + "!", started);
  const text = context ? await boundedContext(context, { timeoutMs: contextTimeoutMs }) : "";
  assert.fail("fixture barrier failed: " + label + text);
}

async function readCapped(fsp, path, max) {
  let handle;
  try {
    handle = await fsp.open(path, "r");
    const buffer = Buffer.alloc(max);
    const { bytesRead } = await handle.read(buffer, 0, max, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } catch (error) {
    return error?.code === "ENOENT" ? "" : "<read failed>";
  } finally {
    handle?.close().catch(ignore);
  }
}

// At most LIMITS.rows presence files, each read capped (never the full scan
// of listPresence). A truncated or malformed file is shown as capped raw text.
async function presenceRows(fsp, root) {
  const rows = [];
  let more = false;
  try {
    for await (const entry of await fsp.opendir(join(root, "presence"))) {
      if (!entry.name.endsWith(".json")) continue;
      if (rows.length >= LIMITS.rows) { more = true; break; }
      const raw = await readCapped(fsp, join(root, "presence", entry.name), LIMITS.fileBytes);
      let row;
      try { row = JSON.stringify(JSON.parse(raw)); } catch { row = JSON.stringify(raw); }
      rows.push(cap(row, LIMITS.entryChars));
    }
  } catch (error) {
    if (error?.code !== "ENOENT") return "rows: <failed>";
  }
  return cap("rows(" + rows.length + (more ? "+" : "") + "): [" + rows.join(",") + "]", LIMITS.totalChars / 2);
}

function probePid(raw, kill) {
  if (!raw) return "no-pid";
  if (!/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > LIMITS.maxPid) return "invalid-pid";
  try { kill(Number(raw), 0); return "signal0-ok"; } catch (error) {
    return typeof error?.code === "string" ? error.code : "signal0-failed";
  }
}

// Per role (first, so rows cannot crowd it out), tick count, PID signal-zero probe, retired marker
// and the capped tick-error log, then presence rows (capped at half the output).
// At most LIMITS.files per-role file operations.
export async function collectContext({ root, work, roles }, { fsp = nodeFsp, kill = process.kill } = {}) {
  const lines = [];
  let budget = LIMITS.files;
  const take = op => budget-- > 0 ? op() : "<file cap>";
  const file = name => join(work, name);
  for (const role of roles) {
    try {
      const ticks = await take(() => fsp.stat(file(role + ".ticks")).then(stat => String(stat.size), () => "0"));
      const raw = String(await take(() => readCapped(fsp, file(role + ".pid"), 32))).trim();
      const probe = raw === "<file cap>" ? raw : probePid(raw, kill);
      const retired = await take(() => fsp.access(file(role + ".retired")).then(() => "true", () => "false"));
      const tickError = await take(() => readCapped(fsp, file(role + ".tick-error"), LIMITS.fileBytes));
      lines.push(role + ": ticks=" + ticks + " pid=" + cap(raw || "none", 32) + " probe=" + probe
        + " retired=" + retired + " tick-error=" + JSON.stringify(tickError));
    } catch { lines.push(role + ": <failed>"); }
  }
  lines.push(await presenceRows(fsp, root));
  return cap(lines.join("\n"), LIMITS.totalChars);
}
