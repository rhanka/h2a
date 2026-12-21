#!/usr/bin/env node
/**
 * Bridge liveness hook for SessionStart and UserPromptSubmit.
 *
 * Detects (cheaply, no network) that THIS session's h2a MCP bridge is not
 * running — the situation after a host account switch or plugin upgrade,
 * where the host drops the MCP stdio child and does not respawn it until
 * /reload-plugins. Emits ONE short additionalContext guiding the human to
 * reload the host's plugins. Rate-limited (once per N minutes per session),
 * silent when healthy or when the check cannot decide, always exits 0.
 *
 * Detection (pure local, no credential files):
 *   1. Resolve the OWNING HOST PROCESS of this hook: its immediate parent,
 *      skipping the host's `sh -c` hook wrapper. A session manager or init
 *      parents unrelated processes, so sharing one proves nothing — only the
 *      immediate owning host process (pid + /proc startTime, which pins the
 *      incarnation against PID reuse) identifies the session. This mirrors
 *      `hostParent` in src/runtime/local-files/presence.ts.
 *   2. Scan H2A_ROOT/presence/*.json for a live record whose pid resolves to
 *      the SAME owning host process (presence rows name the bridge process:
 *      host CLI -> h2a-bridge-shim.mjs relay -> h2a registry-bridge serve;
 *      the relay hop is skipped like presence.ts does). Host is never guessed
 *      from cwd/source strings.
 *   3. If no live presence matches, scan /proc cmdline for a bridge process
 *      (plugin shim, registry-bridge serve, direct-stdio mcp-serve) owned by
 *      the same host process.
 *   4. Tri-state verdict: connected / disconnected / unknown. When the check
 *      cannot decide (e.g. a live presence row whose pid's stat is
 *      unreadable), the hook stays SILENT — unknown != disconnected.
 *
 * Only /proc/<pid>/stat, /proc/<pid>/cmdline and /proc/<pid>/comm are read —
 * the process environment file is NEVER read (it would pull the bridge's
 * inherited env, potentially holding API keys, into hook memory).
 */
import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const MESSAGE =
  "h2a MCP is disconnected in this session (account switch or upgrade): reload the host's plugins (Claude Code: /reload-plugins)";
const RATE_LIMIT_MS = 15 * 60 * 1000;
const HEARTBEAT_FRESH_MS = 5 * 60 * 1000;
/** Bound on wrapper hops skipped while resolving an owning host process. */
const MAX_WRAPPER_HOPS = 4;
/** Session managers / init parent unrelated processes: owning one proves nothing. */
const SESSION_MANAGER_COMMS = new Set(["systemd", "init", "tmux", "screen"]);
/** Shells that appear as `sh -c "<command>"` wrappers around host-spawned children. */
const SHELL_COMMS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);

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

/** Read /proc/<pid>/stat, return { ppid, startTime } (startTime = field 22,
 *  clock ticks since boot — the same unit presence rows stamp). Parses from
 *  the last ')' backwards because comm (field 2) is parenthesised and may
 *  contain spaces. Returns undefined when unreadable. */
function readStatFrame(pid, procRoot) {
  try {
    const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const rest = stat.slice(close + 1).trim().split(/\s+/);
    const ppid = Number(rest[1]);
    const startTime = Number(rest[19]);
    if (!Number.isInteger(ppid) || ppid <= 0 || !Number.isSafeInteger(startTime) || startTime < 0) return undefined;
    return { ppid, startTime };
  } catch {
    return undefined;
  }
}

function readProcFile(pid, name, procRoot) {
  try {
    return readFileSync(join(procRoot, String(pid), name), "utf8");
  } catch {
    return undefined;
  }
}

function commOf(pid, procRoot) {
  const raw = readProcFile(pid, "comm", procRoot);
  return raw === undefined ? undefined : raw.trim();
}

function argvOf(pid, procRoot) {
  const raw = readProcFile(pid, "cmdline", procRoot);
  if (raw === undefined) return undefined;
  return raw.split("\0").filter((token) => token.length > 0);
}

/** True when argv is the plugin shim relay: `node <root>/scripts/h2a-bridge-shim.mjs ...`
 *  (the shim path is the script argument, argv[1] under node) or a direct
 *  shebang exec (argv[0]). An editor opening the shim file as a data argument
 *  (e.g. `vim .../h2a-bridge-shim.mjs`) must NOT match. */
function isShimArgv(argv) {
  if (argv === undefined || argv.length === 0) return false;
  const shimAt = (i) => argv[i] !== undefined && argv[i].endsWith("h2a-bridge-shim.mjs");
  const nodeAt = (i) => argv[i] !== undefined && /(^|\/)node(js)?$/.test(argv[i]);
  return (nodeAt(0) && shimAt(1)) || shimAt(0);
}

/** True when argv is a `sh -c "<command>"` style wrapper. */
function isShellWrapperArgv(argv) {
  if (argv === undefined || argv.length < 2) return false;
  const base = argv[0].slice(argv[0].lastIndexOf("/") + 1);
  return SHELL_COMMS.has(base) && argv[1] === "-c";
}

/** True when a /proc cmdline names an h2a MCP bridge process (plugin shim
 *  relay, registry-bridge serve — with or without the shim — or direct-stdio
 *  mcp-serve). Matches NUL-delimited argv tokens, never raw substring; the
 *  shim path must sit in the script position (see isShimArgv). The central
 *  daemon (`mcp-central-serve`) does not match any of these. */
function isBridgeCmdline(cmdline) {
  const argv = cmdline.split("\0").filter((token) => token.length > 0);
  if (argv.length === 0) return false;
  if (isShimArgv(argv)) return true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "mcp-serve") return true;
    if ((argv[i] === "registry-bridge" || argv[i].endsWith("/registry-bridge")) &&
        argv.slice(i + 1).includes("serve")) return true;
  }
  return false;
}

/** The live process that OWNS a pid for session attribution: its immediate
 *  parent, skipping wrapper hops — the host's `sh -c` hook wrapper and the
 *  bridge's `h2a-bridge-shim.mjs` relay (the same relay skip `hostParent` in
 *  presence.ts performs). A session manager or init parents unrelated
 *  processes, so sharing one proves nothing: when the walk lands on one, or
 *  any link is unreadable, the owner is UNDEFINED (unattributable).
 *  Returns { pid, startTime } — startTime pins the incarnation so a recycled
 *  pid never matches. */
function owningHost(pid, procRoot) {
  const self = readStatFrame(pid, procRoot);
  if (self === undefined || self.ppid <= 1) return undefined;
  let ownerPid = self.ppid;
  for (let hop = 0; hop < MAX_WRAPPER_HOPS; hop++) {
    const argv = argvOf(ownerPid, procRoot);
    if (argv === undefined) return undefined;
    if (!isShellWrapperArgv(argv) && !isShimArgv(argv)) break;
    const frame = readStatFrame(ownerPid, procRoot);
    if (frame === undefined || frame.ppid <= 1) return undefined;
    ownerPid = frame.ppid;
  }
  const frame = readStatFrame(ownerPid, procRoot);
  if (frame === undefined) return undefined;
  const comm = commOf(ownerPid, procRoot);
  if (comm === undefined || SESSION_MANAGER_COMMS.has(comm)) return undefined;
  return { pid: ownerPid, startTime: frame.startTime };
}

function sameHost(a, b) {
  return a.pid === b.pid && a.startTime === b.startTime;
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

/** Scan presence for a live record owned by THIS session's host process.
 *  Returns true (found), false (none), or undefined (undecidable: presence
 *  dir unreadable, or a live row whose pid cannot be attributed — that row
 *  might be ours, so the verdict must stay silent). */
function scanPresenceForOwnBridge(root, ownHost, now, procRoot) {
  const presenceDir = join(root, "presence");
  let entries;
  try {
    entries = readdirSync(presenceDir);
  } catch {
    return undefined;
  }
  let unattributable = false;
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
    // A row that names a recycled pid (its stamped startTime disagrees with
    // the live process) is not evidence of a live bridge.
    if (typeof record.startTime === "number") {
      const frame = readStatFrame(record.pid, procRoot);
      if (frame === undefined) {
        unattributable = true;
        continue;
      }
      if (frame.startTime !== record.startTime) continue;
    }
    const host = owningHost(record.pid, procRoot);
    if (host === undefined) {
      unattributable = true;
      continue;
    }
    if (sameHost(host, ownHost)) return true;
  }
  return unattributable ? undefined : false;
}

/** Scan /proc for a bridge process owned by this session's host process.
 *  Returns true (found) or false (none). A bridge process whose stat turns
 *  unreadable between the cmdline read and the attribution walk has almost
 *  certainly just exited (cmdline was readable a moment ago), so it is
 *  skipped rather than treated as undecidable. */
function scanProcForOwnBridge(ownHost, procRoot, selfPid) {
  let pids;
  try {
    pids = readdirSync(procRoot).filter((e) => /^\d+$/.test(e));
  } catch {
    return undefined;
  }
  for (const pidStr of pids) {
    const pid = Number(pidStr);
    if (pid === selfPid) continue;
    const cmdline = readProcFile(pid, "cmdline", procRoot);
    if (cmdline === undefined) continue;
    if (!isBridgeCmdline(cmdline)) continue;
    const host = owningHost(pid, procRoot);
    if (host === undefined) continue;
    if (sameHost(host, ownHost)) return true;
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
    const file = join(ledgerDir, `${sessionKey}.json`);
    // Refuse to write through a pre-existing symlink (the read path refuses
    // one too): the ledger must stay a plain file inside the ledger dir.
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) return;
    } catch {
      /* not present yet — fine */
    }
    writeFileSync(file, JSON.stringify({ at: now }), { mode: 0o600 });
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
  return `sess-${createHash("sha256").update(String(sid)).digest("hex").slice(0, 16)}`;
}

/** Tri-state bridge liveness for THIS session: "connected" (a live bridge
 *  owned by this session's host process exists), "disconnected" (presence and
 *  /proc both readable, no own bridge, nothing unattributable), "unknown"
 *  (cannot decide; callers must stay silent). All filesystem roots are
 *  injectable (fixture roots). */
export function checkBridgeLiveness(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const root = options.root ?? resolveRoot(env);
  const procRoot = options.procRoot ?? env.H2A_BRIDGE_LIVENESS_PROC ?? "/proc";
  const selfPidRaw = options.selfPid ?? env.H2A_BRIDGE_LIVENESS_SELF_PID;
  const selfPid = typeof selfPidRaw === "number" ? selfPidRaw : Number(selfPidRaw) || process.pid;

  const ownHost = owningHost(selfPid, procRoot);
  if (ownHost === undefined) return { status: "unknown", reason: "own-host-unreadable" };

  const presence = scanPresenceForOwnBridge(root, ownHost, now, procRoot);
  if (presence === true) return { status: "connected", reason: "live-presence" };

  const proc = scanProcForOwnBridge(ownHost, procRoot, selfPid);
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
