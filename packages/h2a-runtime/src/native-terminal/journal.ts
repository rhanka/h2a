import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { guardTestStateMove, guardTestStateWrite } from "../test-state-guard.js";

export const MAX_HOST_JOURNAL_BYTES = 1024 * 1024;
export const HOST_JOURNAL_DRAIN_MS = 100;
/**
 * Bound for the detached journal writer process to drain already-queued
 * entries after parent IPC disconnect (graceful settle or fatal host crash).
 * When the queue is already empty (normal graceful shutdown after `flush()`),
 * the writer exits immediately via `finish()`; on a fatal crash (where the
 * dying host cannot `await flush()` before exit), both the crash record and
 * the `exit` entry must drain after EOF. 1500 ms absorbs CI/I/O contention
 * while still self-terminating a truly wedged filesystem writer well within
 * test reap bounds.
 */
export const WRITER_DISCONNECT_DRAIN_MS = 1_500;
/**
 * Bound for the host to outlive its writer after a graceful shutdown.
 * A healthy writer has already drained via `flush()` before `settle()` closes
 * IPC and exits immediately; for a wedged writer, this backstop caps the host
 * wait (matching the 500 ms shutdown phases in process.ts and keeping the
 * blocked-writer 1500 ms host-shutdown budget green), while the writer's own
 * `WRITER_DISCONNECT_DRAIN_MS` timer terminates the detached process.
 */
export const WRITER_SETTLE_MS = 500;
type Identity = { pid: number; startTime: number | "unknown"; generation: string };
export type HostJournalEntry =
  | (Identity & { event: "start"; version: string; codePath: string; socket: string })
  | (Identity & { event: "signal"; signal: string })
  | (Identity & { event: "stop"; clean: boolean })
  | (Identity & { event: "listenerFailure"; kind: "unusable" | "unknown"; errno: string | undefined })
  | (Identity & { event: "uncaughtException" | "unhandledRejection" | "startupError"; error: string; stack?: string | undefined; codePath?: string })
  | (Identity & { event: "exit"; exitCode: number; cause: "unknown" | "clean-stop" | "signal" | "listenerFailure" | "uncaughtException" | "unhandledRejection" | "startupError" })
  | { event: "dropped"; count: number };

export function resolveHostJournalPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const state = env["XDG_STATE_HOME"];
  if (state && isAbsolute(state)) return join(state, "h2a", "native-host.log");
  return join(env["HOME"] || homedir(), ".local", "state", "h2a", "native-host.log");
}

let cachedVersion: string | undefined;
export function getRuntimeVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    cachedVersion = typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch { cachedVersion = "unknown"; }
  return cachedVersion;
}

const runtimeDirectory = resolve(fileURLToPath(new URL("../", import.meta.url)));
const pathEnvironment = new Set(["HOME", "PATH", "PWD", "OLDPWD", "TMPDIR", "NODE_PATH", "TERM", "LANG",
  "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "REMOTE_CLI_CONFIG_HOME", "H2A_SESSION_HOST", "H2A_NATIVE_SOCKET",
  "H2A_TEST_QUALIFICATION_ROOT", "H2A_TEST_STATE_ROOT", "H2A_TEST_STATE_RECEIPT", "H2A_TEST_STATE_ATTESTATION",
  "H2A_TEST_STATE_BARRIER", "H2A_TEST_SANDBOX_NONCE", "H2A_TEST_OWNER_HOME", "H2A_TEST_WORKER_ROOT",
  "H2A_TEST_WORKER_PID", "H2A_TEST_STAGE_ROOT"]);
function safeText(value: string): string {
  let result = value.slice(0, 4096);
  for (const [key, secret] of Object.entries(process.env)) {
    if (!pathEnvironment.has(key) && secret && secret.length >= 4) result = result.split(secret).join("[REDACTED]");
  }
  // Same fail-closed shapes as redactCrashText in crash-log.ts (kept in sync:
  // dash/underscore crossing, quoted/JSON/`=` header forms, PEM blocks).
  return result.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/\b(?:bearer|basic)\s+\S+/gi, "[REDACTED]")
    .replace(/["']?(?:authorization|cookie|set-cookie)["']?\s*[:=]\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\s;&"']+)/gi, "[REDACTED]")
    .replace(
      /["']?[\w.-]*?(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|id[_-]?token|auth[_-]?token|private[_-]?key|api[_-]?key|token|secret|passwd|passphrase|password|credential|pass|pwd|auth|session|key)["']?\s*[:=]\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\s;&"']+)/gi,
      "[REDACTED]",
    )
    .replace(
      /(--?(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|id[_-]?token|auth[_-]?token|private[_-]?key|api[_-]?key|token|secret|password|passwd|passphrase|pass|pwd|auth|session|credential|key))\b\s+("[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/gi,
      "$1 [REDACTED]",
    )
    .replace(/:\/\/[^/\s]*@/g, "://[REDACTED]@");
}

// Keep only verified code locations. Messages, function names, arbitrary paths,
// headers and environment objects are never diagnostic journal fields.
function safeStack(raw: string | undefined, codePath: string | undefined): string {
  const frames: string[] = [];
  let runtime: string;
  try { runtime = realpathSync(runtimeDirectory); } catch { return "[REDACTED]"; }
  let entry: string | undefined;
  try {
    if (codePath) {
      const canonical = realpathSync(codePath);
      if (statSync(canonical).isFile()) entry = canonical;
    }
  } catch { /* An unverified entry point grants no location permission. */ }
  for (const line of (raw ?? "").slice(0, 32_768).split("\n").slice(1, 33)) {
    const match = /^\s*at (?:.* \()?((?:file:\/\/\/|\/)[^()\r\n]+):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    try {
      const path = realpathSync(match[1]!.startsWith("file:") ? fileURLToPath(match[1]!) : match[1]!);
      const rel = relative(runtime, path);
      const allowed = path === entry || (rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
      if (allowed && statSync(path).isFile()) frames.push(`at ${safeText(path)}:${match[2]}:${match[3]}`);
    } catch { /* An unverified location is redacted. */ }
  }
  return frames.join("\n") || "[REDACTED]";
}

function payload(entry: HostJournalEntry): Record<string, unknown> {
  const timestamp = new Date().toISOString();
  if (entry.event === "dropped") return { timestamp, event: entry.event, count: entry.count };
  const common = { timestamp, event: entry.event, pid: entry.pid,
    startTime: Number.isSafeInteger(entry.startTime) ? entry.startTime : "unknown", generation: safeText(entry.generation) };
  switch (entry.event) {
    case "start": return { ...common, version: safeText(entry.version), codePath: safeText(entry.codePath), socket: safeText(entry.socket) };
    case "signal": return { ...common, signal: ["SIGTERM", "SIGINT", "SIGHUP"].includes(entry.signal) ? entry.signal : "unknown" };
    case "stop": return { ...common, clean: entry.clean === true };
    case "listenerFailure": return { ...common,
      kind: entry.kind === "unusable" || entry.kind === "unknown" ? entry.kind : "unknown",
      errno: typeof entry.errno === "string" ? entry.errno : undefined };
    case "exit": return { ...common, exitCode: Number.isSafeInteger(entry.exitCode) ? entry.exitCode : "unknown",
      cause: ["unknown", "clean-stop", "signal", "listenerFailure", "uncaughtException", "unhandledRejection", "startupError"].includes(entry.cause) ? entry.cause : "unknown" };
    case "uncaughtException": case "unhandledRejection": case "startupError":
      return { ...common, error: "[REDACTED]", stack: safeStack(entry.stack, entry.codePath) };
  }
}

let dropped = 0;
const pendingDrops = new Map<string, number>();
function drop(logPath: string, count = 1): void {
  dropped += count;
  pendingDrops.set(logPath, (pendingDrops.get(logPath) ?? 0) + count);
}
export function getDroppedJournalEntriesCount(): number { return dropped; }

function privateFile(fd: number): void {
  const info = fstatSync(fd);
  if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())) throw new Error("unsafe journal file");
  fchmodSync(fd, 0o600);
}
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("journal write made no progress");
    offset += written;
  }
}

/** Best effort writer-side append. One lock attempt, no wait or stale-lock
 * reclamation. An orphan lock conservatively causes counted drops until removed
 * by its owner/operator; it never authorizes concurrent unlocked rotation. */
export function appendHostJournal(entry: HostJournalEntry, logPath = resolveHostJournalPath()): boolean {
  let lockFd: number | undefined;
  const lockPath = `${logPath}.lock`, token = `${process.pid}:${randomUUID()}`;
  const rotatedPath = `${logPath}.1`;
  try {
    const dir = dirname(logPath);
    guardTestStateWrite(dir);
    guardTestStateWrite(logPath);
    guardTestStateWrite(lockPath);
    guardTestStateWrite(rotatedPath);
    const text = `${JSON.stringify(payload(entry))}\n`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(dir);
    if (!directory.isDirectory() || (process.getuid && directory.uid !== process.getuid()) || (directory.mode & 0o077) !== 0) throw new Error("unsafe journal directory");
    guardTestStateWrite(lockPath);
    lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    writeAll(lockFd, token);
    // Inspect and rotate only while holding this writer's exclusive lock.
    try {
      guardTestStateWrite(logPath);
      const fd = openSync(logPath, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        privateFile(fd);
        if (fstatSync(fd).size >= MAX_HOST_JOURNAL_BYTES) {
          guardTestStateWrite(rotatedPath);
          guardTestStateMove(logPath, rotatedPath);
          try { unlinkSync(rotatedPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          renameSync(logPath, rotatedPath);
        }
      } finally { closeSync(fd); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    guardTestStateWrite(logPath);
    const fd = openSync(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      privateFile(fd);
      const count = pendingDrops.get(logPath) ?? 0;
      if (count > 0) {
        writeAll(fd, `${JSON.stringify(payload({ event: "dropped", count }))}\n`);
        pendingDrops.delete(logPath);
      }
      writeAll(fd, text);
    } finally { closeSync(fd); }
    return true;
  } catch { drop(logPath); return false; }
  finally {
    if (lockFd !== undefined) {
      try {
        guardTestStateWrite(lockPath);
        const owned = fstatSync(lockFd), current = lstatSync(lockPath);
        if (owned.dev === current.dev && owned.ino === current.ino && readFileSync(lockPath, "utf8") === token) unlinkSync(lockPath);
      } catch { /* Never remove an unproven lock incarnation. */ }
      try { closeSync(lockFd); } catch { /* Journal failures never escape. */ }
    }
  }
}

/** A separate writer process receives terminal observations even after Node's
 * fatal exit. It never retains the host; both graceful flush and writer drain
 * have a fixed deadline. All journal filesystem operations run in its thread. */
export function createHostJournalWriter(logPath = resolveHostJournalPath()): {
  write(entry: HostJournalEntry): void;
  flush(): Promise<void>;
  settle(options?: { terminate?: boolean }): Promise<void>;
} {
  let worker: ChildProcess | undefined, pending = 0;
  const flushes = new Set<() => void>();
  const settle = () => { if (pending === 0) for (const finish of flushes) finish(); };
  try {
    guardTestStateWrite(dirname(logPath));
    guardTestStateWrite(logPath);
    guardTestStateWrite(`${logPath}.lock`);
    guardTestStateWrite(`${logPath}.1`);
    // Preserve source-test loaders, without replaying a host's eval/CLI flags.
    const execArgv: string[] = [];
    for (let index = 0; index < process.execArgv.length; index += 1) {
      const arg = process.execArgv[index]!;
      if (["--import", "--loader", "--experimental-loader"].includes(arg)) execArgv.push(arg, process.execArgv[++index]!);
      else if (/^--(?:import|loader|experimental-loader)=/.test(arg)) execArgv.push(arg);
    }
    worker = fork(fileURLToPath(import.meta.url), ["--native-host-journal-writer", logPath],
      { execArgv, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    worker.on("message", (written: boolean) => {
      if (!written) dropped += 1; // The worker retains its pending drop receipt.
      pending = Math.max(0, pending - 1);
      settle();
    });
    const unavailable = () => { if (pending > 0) drop(logPath, pending); pending = 0; worker = undefined; settle(); };
    worker.on("error", unavailable);
    worker.on("exit", unavailable);
    worker.unref();
    worker.channel?.unref();
  } catch { worker = undefined; }
  return { write(entry) {
    if (!worker || pending >= 64) { drop(logPath); return; }
    try {
      const bounded = "error" in entry ? { ...entry, error: "[REDACTED]", stack: entry.stack?.slice(0, 32_768) } : entry;
      worker.send(bounded);
      pending += 1;
      worker.channel?.unref();
    } catch { drop(logPath); }
  }, flush() {
    if (pending === 0) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => { clearTimeout(deadline); flushes.delete(finish); resolve(); };
      const deadline = setTimeout(finish, HOST_JOURNAL_DRAIN_MS);
      flushes.add(finish);
    });
  },
  /**
   * Settle the writer after a graceful shutdown: disconnect it and wait for
   * its exit (bounded by WRITER_SETTLE_MS), so host close implies no further
   * journal I/O into host-owned paths. Later writes are counted as drops and
   * never touch storage. A wedged writer can no longer retain the host: the
   * backstop unrefs the child and resolves during graceful shutdown. A
   * refused startup leaves no running host to own cleanup, so it gives the
   * writer its drain window and terminates it if that window expires.
   */
  settle({ terminate = false } = {}): Promise<void> {
    const child = worker;
    worker = undefined;
    pending = 0;
    for (const finish of [...flushes]) finish();
    if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    try { child.ref(); child.channel?.ref(); } catch { /* Reaped already; the exit wait below still applies. */ }
    try { if (child.connected) child.disconnect(); } catch { /* Channel already gone; exit is imminent. */ }
    return new Promise<void>((resolve) => {
      const cleanup = (timedOut: boolean) => {
        clearTimeout(timer);
        child.off("exit", onExit);
        if (timedOut) { try { child.unref(); child.channel?.unref(); } catch { /* Orphan, as before. */ } }
      };
      const timer = setTimeout(() => {
        if (terminate) {
          child.kill("SIGKILL");
          return; // The direct child's exit is the quiescence boundary.
        }
        cleanup(true);
        resolve();
      }, terminate ? WRITER_DISCONNECT_DRAIN_MS + WRITER_SETTLE_MS : WRITER_SETTLE_MS);
      const onExit = () => { cleanup(false); resolve(); };
      child.once("exit", onExit);
    });
  } };
}

// This coordinator can still enforce a drain deadline when its I/O thread is
// stuck in the filesystem. Parent EOF is a transport observation, not an
// invented host signal or lifecycle event.
if (isMainThread && process.argv[2] === "--native-host-journal-writer" && process.send) {
  const writer = new Worker(new URL(import.meta.url), { workerData: { nativeHostJournal: true, logPath: process.argv[3] } });
  let pending = 0, disconnected = false;
  const finish = () => { if (disconnected && pending === 0) process.exit(0); };
  // Parent death closes the host end of the IPC socketpair before our read
  // side observes EOF (`disconnect`); suppress EPIPE / channel-closed errors
  // so post-mortem entries (`exit`) still finish draining.
  process.on("error", () => {});
  process.on("message", (entry: HostJournalEntry) => { pending += 1; writer.postMessage(entry); });
  writer.on("message", (written: boolean) => {
    pending -= 1;
    if (process.connected) process.send?.(written, () => {});
    finish();
  });
  writer.on("error", () => process.exit(1));
  const disconnect = () => {
    if (disconnected) return;
    disconnected = true;
    finish();
    setTimeout(() => process.exit(0), WRITER_DISCONNECT_DRAIN_MS);
  };
  process.once("disconnect", disconnect);
  // Node can deliver parent EOF before this module loads. In Node 20,
  // process.send remains defined after that event; it is not proof of a live
  // channel. Drain the already-disconnected state too, or the I/O thread
  // retains an orphan writer forever waiting for a second disconnect event.
  if (!process.connected) disconnect();
}

if (!isMainThread && workerData?.nativeHostJournal === true) {
  parentPort?.on("message", (entry: HostJournalEntry) => {
    const written = appendHostJournal(entry, workerData.logPath as string);
    parentPort?.postMessage(written);
  });
}

/**
 * Read the host journal across its rotation (`.1` first, then current), so a
 * crash followed by rotation + restart stays visible instead of showing only
 * the healthy `start`. Corrupt lines are skipped, never thrown.
 */
export function readHostJournal(logPath = resolveHostJournalPath()): HostJournalEntry[] {
  const readOne = (path: string): HostJournalEntry[] => {
    try {
      if (!lstatSync(path).isFile()) return [];
      return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line) as HostJournalEntry]; } catch { return []; }
      });
    } catch { return []; }
  };
  return [...readOne(`${logPath}.1`), ...readOne(logPath)];
}
