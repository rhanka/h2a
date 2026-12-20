#!/usr/bin/env node
/**
 * Bridge liveness hook for SessionStart and UserPromptSubmit.
 *
 * Detects (cheaply, no network, <50 ms) that this session's h2a MCP bridge
 * is not running or not attached — the situation after a Claude Code account
 * switch or plugin upgrade, where the host drops the MCP stdio child and does
 * not respawn it until /reload-plugins. Emits ONE short additionalContext
 * guiding the human to run /reload-plugins. Rate-limited (once per N minutes
 * per session), silent when healthy, always exits 0.
 *
 * Detection strategy (pure local, no network):
 *   1. Scan the h2a bus presence directory (H2A_ROOT/presence/*.json) for a
 *      live record whose host matches this session's host AND whose pid is
 *      alive (kill(pid, 0)).
 *   2. If no live presence matches, scan proc cmdline entries for a running
 *      h2a-bridge-shim.mjs or "registry-bridge serve" process whose
 *      environment carries this session's CLAUDE_CODE_SESSION_ID.
 *   3. If neither finds a live bridge, the bridge is considered disconnected.
 *
 * The guided message is emitted as hookSpecificOutput.additionalContext
 * (Claude Code format) so the host surfaces it to the model without blocking.
 */
import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MESSAGE =
  "h2a MCP is disconnected in this session (account switch or upgrade): run /reload-plugins";
const RATE_LIMIT_MS = 15 * 60 * 1000; // once per 15 minutes per session
const HEARTBEAT_FRESH_MS = 5 * 60 * 1000; // presence heartbeat older than this is stale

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

function pidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isLivePresence(record, now) {
  if (!record || typeof record !== "object") return false;
  if (record.state === "closed" || record.state === "expired") return false;
  if (record.mirroredAt !== undefined) return false;
  const heartbeat = Date.parse(record.heartbeatAt ?? "");
  if (!Number.isFinite(heartbeat)) return false;
  if (now - heartbeat > HEARTBEAT_FRESH_MS) return false;
  return pidAlive(record.pid);
}

function scanPresenceForLiveBridge(root, host, now) {
  const presenceDir = join(root, "presence");
  let entries;
  try {
    entries = readdirSync(presenceDir);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = readFileSync(join(presenceDir, entry), "utf8");
      const record = JSON.parse(raw);
      if (host && record.host !== host) continue;
      if (isLivePresence(record, now)) return true;
    } catch {
      /* skip unreadable/invalid records */
    }
  }
  return false;
}

function scanProcForBridge(sessionId, env) {
  // Look for a running h2a-bridge-shim.mjs or registry-bridge serve process
  // that carries this session's CLAUDE_CODE_SESSION_ID in its environment.
  let pids;
  try {
    pids = readdirSync("/proc").filter((e) => /^\d+$/.test(e));
  } catch {
    return false;
  }
  for (const pidStr of pids) {
    const pid = Number(pidStr);
    if (pid === process.pid) continue;
    let cmdline;
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      continue;
    }
    const isBridge =
      cmdline.includes("h2a-bridge-shim.mjs") ||
      (cmdline.includes("registry-bridge") && cmdline.includes("serve"));
    if (!isBridge) continue;
    // Match by session id in the bridge's environment when available.
    if (sessionId) {
      try {
        const bridgeEnv = readFileSync(`/proc/${pid}/environ`, "utf8");
        if (bridgeEnv.includes(`CLAUDE_CODE_SESSION_ID=${sessionId}`)) return true;
      } catch {
        /* environ unreadable (permissions); fall through to ancestry check */
      }
    }
    // Fallback: any live bridge process counts when no session id is available.
    if (!sessionId) return true;
  }
  return false;
}

function readRateLimitLedger(ledgerDir, sessionKey, now) {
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
  // Hash to a safe filename segment.
  let hash = 0;
  const str = String(sid);
  for (let i = 0; i < str.length; i++) {
    hash = (Math.imul(hash, 31) + str.charCodeAt(i)) | 0;
  }
  return `sess-${(hash >>> 0).toString(16)}`;
}

function detectHost(payload, env) {
  const source = payload?.source ?? payload?.cwd ?? "";
  if (typeof source === "string" && source.includes("codex")) return "codex";
  // Default to claude for the plugin context; the hook is shipped in the
  // claude plugin and codex plugin alike.
  return env.H2A_HOOK_HOST ?? "claude";
}

export function checkBridgeLiveness(options = {}) {
  const env = options.env ?? process.env;
  const payload = options.payload ?? {};
  const now = options.now ?? Date.now();
  const root = options.root ?? resolveRoot(env);
  const host = options.host ?? detectHost(payload, env);
  const sessionId =
    payload?.session_id ?? payload?.sessionId ?? env.CLAUDE_CODE_SESSION_ID ?? undefined;

  const presenceLive = scanPresenceForLiveBridge(root, host, now);
  if (presenceLive) return { connected: true, reason: "live-presence" };

  const procLive = scanProcForBridge(sessionId, env);
  if (procLive) return { connected: true, reason: "live-proc" };

  return { connected: false, reason: "no-live-bridge" };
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
      if (result.connected) {
        process.stdout.write("{}");
        process.exit(0);
      }
      // Rate-limit: once per RATE_LIMIT_MS per session.
      const ledgerDir = resolveLedgerDir(env);
      const sessionKey = sessionKeyOf(payload, env);
      const lastAt = readRateLimitLedger(ledgerDir, sessionKey, now);
      if (lastAt !== null && now - lastAt < RATE_LIMIT_MS) {
        process.stdout.write("{}");
        process.exit(0);
      }
      writeRateLimitLedger(ledgerDir, sessionKey, now);
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: payload?.hook_event_name ?? "UserPromptSubmit",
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

const isMain =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return readFileSync(process.argv[1], "utf8") === readFileSync(new URL(import.meta.url), "utf8");
    } catch {
      return process.argv[1].endsWith("bridge-liveness.mjs");
    }
  })();

if (isMain) {
  runHookCli();
}
