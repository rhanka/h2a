#!/usr/bin/env node
/**
 * Bridge liveness hook for SessionStart and UserPromptSubmit.
 *
 * Detects (cheaply, no network) that THIS session's h2a MCP bridge is not
 * running — the situation after a host account switch or plugin upgrade,
 * where the host drops the MCP stdio child and does not respawn it until
 * /reload-plugins. Emits ONE short additionalContext guiding the human to
 * run /reload-plugins. Rate-limited (once per N minutes per session),
 * silent when healthy or when the check cannot decide, always exits 0.
 *
 * Detection (pure local, no credential files):
 *   1. Build this hook's ancestry set by walking /proc/<pid>/stat ppid
 *      links (cmdline/stat only — the process environment file is NEVER
 *      read: it would pull the bridge's inherited env, potentially holding
 *      API keys, into hook memory).
 *   2. Scan H2A_ROOT/presence/*.json for a live record whose pid's ancestry
 *      intersects this hook's ancestry (same host process tree => same
 *      session). Host is never guessed from cwd/source strings.
 *   3. If no live presence matches, scan /proc cmdline for a bridge process
 *      (h2a-bridge-shim.mjs, registry-bridge serve, mcp-serve) whose
 *      ancestry intersects this hook's.
 *   4. Tri-state verdict: connected / disconnected / unknown. When the
 *      check cannot decide, the hook stays SILENT — unknown != disconnected.
 */
import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MESSAGE =
  "h2a MCP is disconnected in this session (account switch or upgrade): run /reload-plugins";
const RATE_LIMIT_MS = 15 * 60 * 1000;
const HEARTBEAT_FRESH_MS = 5 * 60 * 1000;
const MAX_ANCESTRY_DEPTH = 64;

function resolveRoot(env) {
  if (env.H2A_ROOT && env.H2A_ROOT.length > 0) return env.H2A_ROOT;
  return join(env.HOME || homedir(), "h2a-workspace", ".h2a");
}

function resolveLedgerDir(env) {
  if (env.H2A_BRIDGE_LIVENESS_LEDGER) return env.H2A_BRIDGE_LIVENESS_LEDGER;
  const xdg = env.XDG_STATE_HOME;
  const stateBase = typeof xdg === "string" && xdg.length > 0 ? xdg : join(env.HOME || homedir(), ".local", "state");
  return join(stateBase, "h2a", "bridge-liveness");
}

function pidAlive(pid, procRoot) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    lstatSync(join(procRoot, String(pid)));
    return true;
  } catch {
    return false;
  }
}

/** Read /proc/<pid>/stat, return the ppid (field 4). Parses from the last
 *  ')' backwards because comm (field 2) is parenthesised and may contain
 *  spaces. Returns undefined when unreadable. */
function readPpid(pid, procRoot) {
  try {
    const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const rest = stat.slice(close + 1).trim().split(/\s+/);
    const ppid = Number(rest[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

/** Ancestry set of a pid: itself plus every ancestor up to init, walked via
 *  /proc/<pid>/stat ppid links. Only pids whose stat was read enter the set,
 *  so a partial ancestry can only UNDER-approximate (never a false
 *  "connected"). Bounded depth; unreadable links stop the walk. */
function ancestryOf(pid, procRoot) {
  const set = new Set();
  let current = pid;
  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && current > 1 && !set.has(current); depth++) {
    const ppid = readPpid(current, procRoot);
    if (ppid === undefined) break;
    set.add(current);
    current = ppid;
  }
  return set;
}

function intersects(a, b) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const pid of small) if (large.has(pid)) return true;
  return false;
}

function isLivePresence(record, now, procRoot) {
  if (!record || typeof record !== "object") return false;
  if (record.state === "closed" || record.state === "expired") return false;
  if (record.mirroredAt !== undefined) return false;
  const heartbeat = Date.parse(record.heartbeatAt ?? "");
  if (!Number.isFinite(heartbeat)) return false;
  if (now - heartbeat > HEARTBEAT_FRESH_MS) return false;
  return pidAlive(record.pid, procRoot);
}

/** Scan presence for a live record belonging to THIS session: its pid's
 *  ancestry must intersect the hook's own ancestry (same host process
 *  tree). Returns true (found), false (none), or undefined (undecidable:
 *  presence dir unreadable). */
function scanPresenceForOwnBridge(root, ownAncestry, now, procRoot) {
  const presenceDir = join(root, "presence");
  let entries;
  try {
    entries = readdirSync(presenceDir);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    let record;
    try {
      record = JSON.parse(readFileSync(join(presenceDir, entry), "utf8"));
    } catch {
      continue;
    }
    if (!isLivePresence(record, now, procRoot)) continue;
    if (typeof record.pid !== "number") continue;
    if (intersects(ancestryOf(record.pid, procRoot), ownAncestry)) return true;
  }
  return false;
}

/** True when a /proc cmdline names an h2a MCP bridge process (plugin shim,
 *  registry-bridge serve, or direct-stdio mcp-serve). Matches NUL-delimited
 *  argv tokens, never raw substring. */
function isBridgeCmdline(cmdline) {
  const argv = cmdline.split("\0").filter((token) => token.length > 0);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.endsWith("h2a-bridge-shim.mjs")) return true;
    if (token === "mcp-serve") return true;
    if ((token === "registry-bridge" || token.endsWith("/registry-bridge")) &&
        argv.slice(i + 1).includes("serve")) return true;
  }
  return false;
}

/** Scan /proc for a bridge process whose ancestry intersects this hook's.
 *  Returns true (found), false (none), or undefined (undecidable). */
function scanProcForOwnBridge(ownAncestry, procRoot, selfPid) {
  let pids;
  try {
    pids = readdirSync(procRoot).filter((e) => /^\d+$/.test(e));
  } catch {
    return undefined;
  }
  for (const pidStr of pids) {
    const pid = Number(pidStr);
    if (pid === selfPid) continue;
    let cmdline;
    try {
      cmdline = readFileSync(join(procRoot, pidStr, "cmdline"), "utf8");
    } catch {
      continue;
    }
    if (!isBridgeCmdline(cmdline)) continue;
    if (intersects(ancestryOf(pid, procRoot), ownAncestry)) return true;
  }
  return false;
}

function readRateLimitLedger(ledgerDir, sessionKey) {
  try {
    const file = join(ledgerDir, `${sessionKey}.json`);
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed.at !== "number") return null;
    return parsed.at;
  } catch {
    return null;
  }
}

function writeRateLimitLedger(ledgerDir, sessionKey, now) {
  try {
    mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(ledgerDir, `${sessionKey}.json`), JSON.stringify({ at: now }), { mode: 0o600 });
  } catch {
    /* ledger write failure must never block the host */
  }
}

function sessionKeyOf(payload, env) {
  const sid =
    payload?.session_id ??
    payload?.sessionId ??
    payload?.conversation_id ??
    payload?.thread_id ??
    env.CLAUDE_CODE_SESSION_ID ??
    "";
  let hash = 0;
  const str = String(sid);
  for (let i = 0; i < str.length; i++) {
    hash = (Math.imul(hash, 31) + str.charCodeAt(i)) | 0;
  }
  return `sess-${(hash >>> 0).toString(16)}`;
}

/** Tri-state bridge liveness for THIS session: "connected" (a live bridge
 *  attributed to this session exists), "disconnected" (presence and /proc
 *  both readable, no own bridge), "unknown" (cannot decide; callers must
 *  stay silent). All filesystem roots are injectable (fixture roots). */
export function checkBridgeLiveness(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const root = options.root ?? resolveRoot(env);
  const procRoot = options.procRoot ?? env.H2A_BRIDGE_LIVENESS_PROC ?? "/proc";
  const selfPidRaw = options.selfPid ?? env.H2A_BRIDGE_LIVENESS_SELF_PID;
  const selfPid = typeof selfPidRaw === "number" ? selfPidRaw : Number(selfPidRaw) || process.pid;

  const ownAncestry = ancestryOf(selfPid, procRoot);
  if (ownAncestry.size === 0) return { status: "unknown", reason: "own-ancestry-unreadable" };

  const presence = scanPresenceForOwnBridge(root, ownAncestry, now, procRoot);
  if (presence === true) return { status: "connected", reason: "live-presence" };

  const proc = scanProcForOwnBridge(ownAncestry, procRoot, selfPid);
  if (proc === true) return { status: "connected", reason: "live-proc" };

  if (presence === false && proc === false) {
    return { status: "disconnected", reason: "no-live-bridge" };
  }
  return { status: "unknown", reason: "scan-undecidable" };
}

function runHookCli() {
  let raw = "";
  const timer = setTimeout(() => {
    process.exit(0);
  }, 4000);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    raw += chunk;
    if (raw.length > 1_048_576) {
      clearTimeout(timer);
      process.exit(0);
    }
  });
  process.stdin.on("error", () => {
    clearTimeout(timer);
    process.exit(0);
  });
  process.stdin.on("end", () => {
    clearTimeout(timer);
    let payload = {};
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = {};
    }
    try {
      const env = process.env;
      const now = Date.now();
      const result = checkBridgeLiveness({ payload, env, now });
      if (result.status !== "disconnected") {
        process.stdout.write("{}");
        process.exit(0);
      }
      const ledgerDir = resolveLedgerDir(env);
      const sessionKey = sessionKeyOf(payload, env);
      const lastAt = readRateLimitLedger(ledgerDir, sessionKey);
      if (lastAt !== null && now - lastAt < RATE_LIMIT_MS) {
        process.stdout.write("{}");
        process.exit(0);
      }
      writeRateLimitLedger(ledgerDir, sessionKey, now);
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: payload?.hook_event_name ?? "SessionStart",
            additionalContext: MESSAGE
          }
        })
      );
      process.exit(0);
    } catch {
      process.stdout.write("{}");
      process.exit(0);
    }
  });
}

const isMain = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  runHookCli();
}
