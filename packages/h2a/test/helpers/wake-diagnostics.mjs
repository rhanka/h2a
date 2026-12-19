// Fixture diagnostics for pty-native-wake-ownership (test-only).
// Every export is best-effort: it never throws, never replaces the error it
// records, and bounds what it reads and emits. A failed or stalled diagnostic
// degrades to a fixed fallback string.
import * as nodeFs from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

export const LIMITS = Object.freeze({
  entryChars: 1024, // one formatted value (error stack, rows JSON)
  fileBytes: 2048, // bytes read from any one diagnostic file
  files: 12, // diagnostic files opened or stat-ed per collection
  rows: 16, // presence rows serialized
  totalChars: 8192, // whole context appended to a barrier failure
  tickErrorBytes: 4096, // size cap of a <role>.tick-error log
  timeoutMs: 3000, // wall bound of one collection
});
export const UNAVAILABLE = "\ncontext: unavailable";
const TIMEOUT = Symbol("timeout");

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

// Write this process PID off the synchronous startup path; a failure is dropped.
export function writePidLater(path, pid, { fs = nodeFs, schedule = setImmediate } = {}) {
  try {
    schedule(() => { try { fs.writeFileSync(path, String(pid)); } catch { /* diagnostic only */ } })?.unref?.();
  } catch { /* diagnostic only */ }
}

// Append a capped description of a tick error after the error has escaped.
export function recordTickErrorLater(path, error, { fs = nodeFs, schedule = setImmediate } = {}) {
  try {
    schedule(() => {
      try {
        let size = 0;
        try { size = fs.statSync(path).size; } catch { size = 0; }
        if (size >= LIMITS.tickErrorBytes) return;
        fs.appendFileSync(path, describe(error).slice(0, LIMITS.tickErrorBytes - size - 1) + "\n");
      } catch { /* diagnostic only */ }
    })?.unref?.();
  } catch { /* diagnostic only */ }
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
    return typeof value === "string" ? "\n" + cap(value, maxChars) : UNAVAILABLE;
  } catch { return UNAVAILABLE; } finally { clearTimeout(timer); }
}

function readCapped(fs, path, max) {
  let fd;
  try {
    fd = fs.openSync(path, "r");
    const buffer = Buffer.alloc(max);
    return buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, max, 0));
  } catch (error) {
    return error?.code === "ENOENT" ? "" : "<read failed>";
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* diagnostic only */ }
  }
}

// Presence rows plus, per role, tick count, PID signal-zero probe, retired marker
// and the capped tick-error log. At most LIMITS.files file operations.
export async function collectContext({ root, work, roles }, { fs = nodeFs, list, kill = process.kill } = {}) {
  const lines = [];
  try {
    list ??= (await import("../../dist/index.js")).listPresence;
    const rows = list(root, { includeExpired: true, sweep: false });
    lines.push("rows(" + rows.length + "): " + cap(JSON.stringify(rows.slice(0, LIMITS.rows)), LIMITS.entryChars));
  } catch { lines.push("rows: <failed>"); }
  let budget = LIMITS.files;
  const take = op => budget-- > 0 ? op() : "<file cap>";
  const join = name => work + "/" + name;
  for (const role of roles) {
    try {
      const ticks = take(() => { try { return String(fs.statSync(join(role + ".ticks")).size); } catch { return "0"; } });
      const raw = take(() => readCapped(fs, join(role + ".pid"), 32)).trim();
      let probe = "no-pid";
      if (/^[1-9]\d{0,9}$/.test(raw)) {
        try { kill(Number(raw), 0); probe = "signal0-ok"; } catch (error) { probe = typeof error?.code === "string" ? error.code : "signal0-failed"; }
      } else if (raw) probe = "invalid-pid";
      const retired = take(() => { try { return String(fs.existsSync(join(role + ".retired"))); } catch { return "unknown"; } });
      const tickError = take(() => readCapped(fs, join(role + ".tick-error"), LIMITS.fileBytes));
      lines.push(role + ": ticks=" + ticks + " pid=" + cap(raw || "none", 32) + " probe=" + probe
        + " retired=" + retired + " tick-error=" + JSON.stringify(tickError));
    } catch { lines.push(role + ": <failed>"); }
  }
  return cap(lines.join("\n"), LIMITS.totalChars);
}

// Run collectContext in a worker so a stalled synchronous read cannot block the
// failing barrier or its cleanup; the worker is terminated once bounded.
export async function contextFromWorker(data, options) {
  let worker;
  try {
    return await boundedContext(() => new Promise((resolve, reject) => {
      worker = new Worker(new URL(import.meta.url), { workerData: { wakeDiagnostics: data }, stdout: true, stderr: true });
      worker.unref();
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", reject);
    }), options);
  } finally {
    try { worker?.terminate().catch(() => {}); } catch { /* diagnostic only */ }
  }
}

if (!isMainThread && workerData?.wakeDiagnostics) {
  parentPort.postMessage(await collectContext(workerData.wakeDiagnostics).catch(() => "rows: <failed>"));
}
