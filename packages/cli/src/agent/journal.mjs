import { createHash } from "node:crypto";
import {
  appendFileSync, closeSync, constants, fstatSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readFileSync, realpathSync, rmdirSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const recordLimit = 2 ** 21, sessionLimit = 2 ** 24;
const decoder = new TextDecoder("utf8", { fatal: true });
const noLink = constants.O_NOFOLLOW ?? 0;

function location({ home, env, worktree = process.cwd(), profile, tenant, principal, workspace }, id, create) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error("Invalid session ID");
  const scope = JSON.stringify([realpathSync(worktree), profile, tenant, principal, workspace]);
  const digest = createHash("sha256").update(scope).digest("hex");
  const base = env.XDG_STATE_HOME;
  let dir = base && isAbsolute(base) ? base : join(home, ".local", "state");
  for (const name of ["sentropic", "stp", digest]) {
    dir = join(dir, name);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    const forbidden = name === "sentropic" ? 0o022 : 0o077;
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & forbidden))) {
      throw Error("Unsafe journal directory");
    }
  }
  return join(dir, id + ".jsonl");
}

function scrub(key, value) {
  if (/authorization|token|api[-_]?key|secret|password|cookie/i.test(key)) return "[REDACTED]";
  if (typeof value !== "string") return value;
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/\b(?:(?:bearer|basic)\s+|gw-v2-|sk-|gh[pousr]_|github_pat_)[^\s"',;]+/gi, "[REDACTED]")
    .replace(/(?:authorization|token|api[-_]?key|secret|password|cookie)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, "[REDACTED]");
}

// Validate the serialized record on both write and recovery.
function accept(record, pending) {
  const { type, callId } = record;
  if (type === "commit" && !pending.size &&
      [record.prompt, record.model, record.content].every((v) => typeof v === "string" && v.length)) return;
  if (typeof callId === "string" && callId.length) {
    if (type === "intent" && !pending.has(callId)) return pending.add(callId);
    if (type === "outcome" && pending.delete(callId)) return;
  }
  throw Error("Invalid journal record or unresolved intent");
}

function scan(fd) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > sessionLimit ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) throw Error("Unsafe journal");
  const bytes = readFileSync(fd);
  const commits = [], pending = new Set();
  // An unterminated line is never decoded, even if its JSON would parse.
  let offset = 0, committed = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    if (end < 0 || end - offset >= recordLimit) break;
    try {
      const record = JSON.parse(decoder.decode(bytes.subarray(offset, end)));
      accept(record, pending);
      offset = end + 1;
      if (record.type === "commit") {
        commits.push(record);
        committed = offset;
      }
    } catch { break; }
  }
  return { commits, unresolved: [...pending], quarantined: committed !== bytes.length, size: bytes.length };
}

export function recoverJournal(scope, id) {
  const fd = openSync(location(scope, id, false), constants.O_RDONLY | noLink | constants.O_NONBLOCK);
  try { return scan(fd); } finally { closeSync(fd); }
}

export function openJournal(scope, id) {
  const path = location(scope, id, true);
  // A crash leaves the lock for reconciliation. Read-only recovery remains available.
  const lock = path + ".lock";
  try { mkdirSync(lock, 0o700); }
  catch (err) {
    if (err.code === "EEXIST") throw Error("Session busy");
    throw err;
  }
  let fd, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try { if (fd !== undefined) closeSync(fd); } finally { rmdirSync(lock); }
  }
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | noLink | constants.O_NONBLOCK, 0o600);
    const state = scan(fd);
    if (state.quarantined) throw Error("Journal quarantined for reconciliation");
    if (!state.size && process.platform !== "win32") {
      const dir = openSync(dirname(path), "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
    const pending = new Set();
    function append(record) {
      if (closed) throw Error("Journal closed");
      const line = JSON.stringify(record, scrub) + "\n";
      const length = Buffer.byteLength(line);
      if (length > recordLimit || state.size + length > sessionLimit) throw Error("Journal byte limit exceeded");
      accept(JSON.parse(line), pending);
      try {
        appendFileSync(fd, line);
        fsyncSync(fd);
        state.size += length;
      } catch (err) {
        close();
        throw err;
      }
    }
    return { path, append, close };
  } catch (err) {
    close();
    throw err;
  }
}
