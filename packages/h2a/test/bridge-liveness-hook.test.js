import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkBridgeLiveness } from "../hooks/bridge-liveness.mjs";

const HOOK_PATH = fileURLToPath(new URL("../hooks/bridge-liveness.mjs", import.meta.url));
const TMP = join(process.cwd(), ".tmp");

let fixtureCounter = 0;
function makeFixture(t) {
  const dir = join(TMP, `bridge-liveness-${process.pid}-${fixtureCounter++}`);
  const procRoot = join(dir, "proc");
  const root = join(dir, "bus");
  const ledgerDir = join(dir, "ledger");
  mkdirSync(procRoot, { recursive: true });
  mkdirSync(join(root, "presence"), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, procRoot, root, ledgerDir };
}

/**
 * Write a fake /proc/<pid> entry: stat (with ppid + starttime), comm, and
 * cmdline. stat format: pid (comm) state ppid ... — comm is parenthesised;
 * field 22 (starttime, clock ticks since boot) sits at index 19 after the
 * comm. cmdline defaults to `<comm>\0` (a realistic minimal argv); pass
 * cmdline: null to leave it absent.
 */
function fakeProc(procRoot, pid, { ppid = 1, cmdline, comm = "fixture", startTime } = {}) {
  const dir = join(procRoot, String(pid));
  mkdirSync(dir, { recursive: true });
  const birth = startTime ?? 1000 + pid; // distinct, stable per pid
  // fields after comm: [0]=state [1]=ppid ... [19]=starttime
  const fields = ["S", String(ppid)];
  while (fields.length < 19) fields.push("0");
  fields.push(String(birth));
  writeFileSync(join(dir, "stat"), `${pid} (${comm}) ${fields.join(" ")}\n`);
  writeFileSync(join(dir, "comm"), `${comm}\n`);
  const argv = cmdline === undefined ? `${comm}\0` : cmdline;
  if (argv !== null) {
    writeFileSync(join(dir, "cmdline"), argv);
  }
}

function livePresence(overrides = {}) {
  return {
    sessionId: "sess:fixture",
    instance: "claude:fixture:abc123",
    host: "claude",
    pid: 4242,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    state: "live",
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: [],
    ...overrides
  };
}

function writePresence(root, name, record) {
  writeFileSync(join(root, "presence", name), JSON.stringify(record));
}

// --- checkBridgeLiveness unit tests (fixture /proc + fixture presence) ---
//
// Fixture topologies mirror the real process trees:
//   terminal (80) -> host CLI (90, comm claude/codex) -> sh -c wrapper -> hook (100)
//   host CLI (90) -> shim relay (4100, node h2a-bridge-shim.mjs) -> bridge (4200, presence pid)
// Presence rows name the BRIDGE process pid (agentPid = the registry-bridge
// serve child of the shim relay), so attribution walks bridge -> shim -> host.

/** Standard single-session fixture: hook 100 under host 90 under terminal 80. */
function singleSessionFixture(t, { hostComm = "claude", hostCmdline } = {}) {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 80, { ppid: 1, comm: "gnome-terminal-server", cmdline: "gnome-terminal-server\0" });
  fakeProc(procRoot, 90, { ppid: 80, comm: hostComm, cmdline: hostCmdline ?? `${hostComm}\0` });
  fakeProc(procRoot, 100, { ppid: 90, comm: "node", cmdline: "node\0/h2a/hooks/bridge-liveness.mjs\0" });
  return { procRoot, root };
}

/** Add the real bridge chain under host 90: shim relay 4100 -> bridge 4200. */
function addShimBridge(procRoot, { shimPid = 4100, bridgePid = 4200, hostPid = 90, bridgeCmdline } = {}) {
  fakeProc(procRoot, shimPid, {
    ppid: hostPid, comm: "node",
    cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0"
  });
  fakeProc(procRoot, bridgePid, {
    ppid: shimPid, comm: "node",
    cmdline: bridgeCmdline ?? "node\0/h2a/dist/bin.js\0registry-bridge\0serve\0--host\0claude\0"
  });
  return bridgePid;
}

test("connected when a live presence row's bridge is owned by the same host process", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const bridgePid = addShimBridge(procRoot);
  writePresence(root, "sess__fixture.json", livePresence({ pid: bridgePid }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
  assert.equal(result.reason, "live-presence");
});

test("disconnected when presence and /proc are readable but no own bridge exists", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // An unrelated process tree with no bridge.
  fakeProc(procRoot, 500, { ppid: 1, comm: "bash", cmdline: "bash\0" });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
  assert.equal(result.reason, "no-live-bridge");
});

test("multi-session isolation: another session's live bridge does NOT mark this session connected", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // A DIFFERENT host session under the same terminal: host 6000 -> shim 7000 -> bridge 7100.
  fakeProc(procRoot, 6000, { ppid: 80, comm: "claude", cmdline: "claude\0" });
  const otherBridge = addShimBridge(procRoot, { shimPid: 7000, bridgePid: 7100, hostPid: 6000 });
  writePresence(root, "sess__other.json", livePresence({ pid: otherBridge, sessionId: "sess:other" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("non-Claude host: a codex host tree with its own live bridge is connected", (t) => {
  const { procRoot, root } = singleSessionFixture(t, { hostComm: "codex" });
  // Codex invokes `h2a registry-bridge serve` DIRECTLY (no shim relay).
  fakeProc(procRoot, 4242, { ppid: 90, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0registry-bridge\0serve\0--host\0codex\0" });
  writePresence(root, "sess__codex.json", livePresence({ pid: 4242, host: "codex" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
});

test("codex-named cwd is irrelevant: host is never guessed from path strings", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const bridgePid = addShimBridge(procRoot);
  writePresence(root, "sess__fixture.json", livePresence({ pid: bridgePid }));

  // payload.cwd contains "codex" — must not change the verdict.
  const result = checkBridgeLiveness({
    root, procRoot, selfPid: 100, now: Date.now(),
    payload: { cwd: "/home/u/codex-demo", session_id: "sess:fixture" }
  });
  assert.equal(result.status, "connected");
});

test("direct-stdio mcp-serve bridge process is detected via /proc cmdline", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // No presence row; the bridge is found by cmdline scan alone. Direct stdio:
  // the host spawns `h2a mcp-serve` with no shim relay in between.
  fakeProc(procRoot, 4242, { ppid: 90, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0mcp-serve\0--host\0claude\0" });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
  assert.equal(result.reason, "live-proc");
});

test("registry-bridge serve detected via /proc cmdline without presence", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  addShimBridge(procRoot);

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
  assert.equal(result.reason, "live-proc");
});

test("unrelated process mentioning bridge words in argv does not match", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // "mcp-serve" as a substring of a longer token must not match.
  fakeProc(procRoot, 500, { ppid: 80, comm: "vim", cmdline: "vim\0my-mcp-serve-notes.txt\0" });
  fakeProc(procRoot, 501, { ppid: 80, comm: "cat", cmdline: "cat\0registry-bridge\0" }); // no "serve" arg

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("stale heartbeat presence row does not count as live", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // Pid 4242 is alive under the same host but has NO bridge cmdline, so only
  // the presence row could mark connected — and its heartbeat is 10 min old.
  fakeProc(procRoot, 4242, { ppid: 90, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0some-other-command\0" });
  const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 min old
  writePresence(root, "sess__stale.json", livePresence({ pid: 4242, heartbeatAt: stale }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("closed state presence row does not count as live", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // Pid 4242 alive under the same host, no bridge cmdline: only the row could connect.
  fakeProc(procRoot, 4242, { ppid: 90, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0some-other-command\0" });
  writePresence(root, "sess__closed.json", livePresence({ pid: 4242, state: "closed" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("mirrored presence row (remote pid) does not count as this session's bridge", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  fakeProc(procRoot, 4242, { ppid: 90, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0some-other-command\0" });
  writePresence(root, "sess__mirror.json", livePresence({ pid: 4242, mirroredAt: new Date().toISOString() }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("dead pid in presence row does not count as live", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // pid 4242 has NO /proc entry (dead).
  writePresence(root, "sess__dead.json", livePresence({ pid: 4242 }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("unknown when presence dir is unreadable (silent, not disconnected)", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // Remove the presence dir entirely.
  rmSync(join(root, "presence"), { recursive: true, force: true });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "unknown");
});

test("unknown when /proc root is unreadable", (t) => {
  const { root } = makeFixture(t);
  const result = checkBridgeLiveness({
    root,
    procRoot: join(root, "nonexistent-proc"),
    selfPid: 100,
    now: Date.now()
  });
  assert.equal(result.status, "unknown");
});

test("bridge process in a DIFFERENT session tree does not mark connected (proc scan)", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // Another host session's bridge under a different host CLI (6000).
  fakeProc(procRoot, 6000, { ppid: 80, comm: "claude", cmdline: "claude\0" });
  addShimBridge(procRoot, { shimPid: 7000, bridgePid: 7100, hostPid: 6000 });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

// --- Round-3 RED tests: real-world shared-ancestor topologies ---

/**
 * Two independent host sessions under a SHARED tmux server, itself under a
 * shared `systemd --user` — the standard Linux desktop/SSH topology. Session A
 * has a live bridge; session B has none. Session B's hook must still report
 * DISCONNECTED: sharing tmux/systemd --user proves nothing (a session manager
 * parents unrelated processes).
 *
 * Tree (ppid links):
 *   1 <- 1000 (systemd --user) <- 2000 (tmux server)
 *   2000 <- 4000 (claude A) <- 4100 (shim A) <- 4200 (bridge A, presence pid)
 *   2000 <- 5000 (claude B) <- 5050 (sh -c wrapper) <- 5100 (hook B)
 */
function sharedTmuxFixture(t) {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 1000, { ppid: 1, comm: "systemd", cmdline: "systemd\0--user\0" });
  fakeProc(procRoot, 2000, { ppid: 1000, comm: "tmux", cmdline: "tmux\0new-session\0" });
  // Session A: host CLI -> shim relay -> bridge (presence row names the bridge pid).
  fakeProc(procRoot, 4000, { ppid: 2000, comm: "claude", cmdline: "claude\0" });
  fakeProc(procRoot, 4100, { ppid: 4000, comm: "node", cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0" });
  fakeProc(procRoot, 4200, { ppid: 4100, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0registry-bridge\0serve\0--host\0claude\0" });
  // Session B: host CLI -> sh -c wrapper -> hook.
  fakeProc(procRoot, 5000, { ppid: 2000, comm: "claude", cmdline: "claude\0" });
  fakeProc(procRoot, 5050, { ppid: 5000, comm: "sh", cmdline: "sh\0-c\0node /h2a/hooks/bridge-liveness.mjs\0" });
  fakeProc(procRoot, 5100, { ppid: 5050, comm: "node", cmdline: "node\0/h2a/hooks/bridge-liveness.mjs\0" });
  return { procRoot, root };
}

test("shared tmux/systemd --user ancestor: session A's live bridge does NOT mark session B connected (presence)", (t) => {
  const { procRoot, root } = sharedTmuxFixture(t);
  writePresence(root, "sess__a.json", livePresence({ pid: 4200, sessionId: "sess:a" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 5100, now: Date.now() });
  assert.equal(result.status, "disconnected");
  assert.equal(result.reason, "no-live-bridge");
});

test("shared tmux/systemd --user ancestor: session A's live bridge does NOT mark session B connected (proc scan)", (t) => {
  const { procRoot, root } = sharedTmuxFixture(t);
  // No presence row at all: session A's bridge is only visible via /proc cmdline.
  const result = checkBridgeLiveness({ root, procRoot, selfPid: 5100, now: Date.now() });
  assert.equal(result.status, "disconnected");
  assert.equal(result.reason, "no-live-bridge");
});

test("shared tmux ancestor: session B's OWN bridge (same host CLI) marks B connected", (t) => {
  const { procRoot, root } = sharedTmuxFixture(t);
  // Session B has its own bridge under its own host CLI 5000.
  fakeProc(procRoot, 6100, { ppid: 5000, comm: "node", cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0" });
  fakeProc(procRoot, 5200, { ppid: 6100, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0registry-bridge\0serve\0" });
  writePresence(root, "sess__b.json", livePresence({ pid: 5200, sessionId: "sess:b" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 5100, now: Date.now() });
  assert.equal(result.status, "connected");
  assert.equal(result.reason, "live-presence");
});

test("hook spawned directly by the host CLI (no sh -c wrapper) still attributes correctly", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // singleSessionFixture already parents the hook (100) directly to the host
  // (90) with no sh -c wrapper in between.
  const bridgePid = addShimBridge(procRoot);
  writePresence(root, "sess__fixture.json", livePresence({ pid: bridgePid }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
});

test("vim editing h2a-bridge-shim.mjs is not a bridge process (argv position matters)", (t) => {
  const { procRoot, root } = sharedTmuxFixture(t);
  // A sibling editor under the SAME tmux, opening the shim file as an argument.
  fakeProc(procRoot, 6000, { ppid: 2000, comm: "vim", cmdline: "vim\0/src/h2a/packages/h2a/scripts/h2a-bridge-shim.mjs\0" });
  // Session A's bridge exists but belongs to session A (host 4000), not B.
  writePresence(root, "sess__a.json", livePresence({ pid: 4200, sessionId: "sess:a" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 5100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("live presence row with unreadable /proc/<pid>/stat stays UNKNOWN (silent), not disconnected", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // pid 4242 exists (pidAlive true) but has NO stat file: attribution impossible.
  mkdirSync(join(procRoot, "4242"), { recursive: true });
  writePresence(root, "sess__fixture.json", livePresence({ pid: 4242 }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "unknown");
});

test("PID reuse: presence row whose startTime does not match the live pid's startTime does not count", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  // Pid 4242 is alive under the SAME host, but the presence row was written by
  // a PREVIOUS incarnation of pid 4242 (row startTime 111); the live process
  // now at 4242 has a different startTime (fakeProc default). The row names a
  // recycled pid: it must not count as this session's live bridge. No bridge
  // cmdline on 4242, so only the row could mark connected.
  fakeProc(procRoot, 4242, { ppid: 90, comm: "node", cmdline: "node\0/h2a/dist/bin.js\0some-other-command\0" });
  writePresence(root, "sess__fixture.json", livePresence({ pid: 4242, startTime: 111 }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
  assert.equal(result.reason, "no-live-bridge");
});

test("central daemon process (mcp-central-serve under systemd --user) is not this session's bridge", (t) => {
  const { procRoot, root } = sharedTmuxFixture(t);
  // The shared central daemon: node ... mcp-central-serve, parented to systemd --user.
  fakeProc(procRoot, 3000, { ppid: 1000, comm: "node", cmdline: "node\0--max-old-space-size=4096\0/h2a/dist/bin.js\0mcp-central-serve\0--root\0/h2a\0" });
  // Session A's bridge exists (belongs to A).
  writePresence(root, "sess__a.json", livePresence({ pid: 4200, sessionId: "sess:a" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 5100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

// --- CLI-level tests (spawn the hook as a subprocess, isolated env) ---

function invokeCli(payload, env) {
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 5000
  });
}

test("CLI: emits guided message when disconnected, exits 0", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const ledgerDir = join(root, "..", "ledger");
  // An unrelated process tree with no bridge.
  fakeProc(procRoot, 500, { ppid: 1, comm: "bash", cmdline: "bash\0" });

  const r = invokeCli(
    { session_id: "sess:cli-disc", hook_event_name: "UserPromptSubmit" },
    {
      H2A_ROOT: root,
      H2A_BRIDGE_LIVENESS_LEDGER: ledgerDir,
      H2A_BRIDGE_LIVENESS_PROC: procRoot,
      H2A_BRIDGE_LIVENESS_SELF_PID: "100"
    }
  );
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const msg = out.hookSpecificOutput?.additionalContext;
  assert.ok(msg, `expected a guided message, got: ${r.stdout}`);
  assert.match(msg, /h2a MCP is disconnected/i);
  assert.match(msg, /\/reload-plugins/);
  assert.equal(out.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
});

test("CLI: silent when a live own bridge exists", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const ledgerDir = join(root, "..", "ledger");
  const bridgePid = addShimBridge(procRoot);
  writePresence(root, "sess__fixture.json", livePresence({ pid: bridgePid }));

  const r = invokeCli(
    { session_id: "sess:cli-live", hook_event_name: "UserPromptSubmit" },
    {
      H2A_ROOT: root,
      H2A_BRIDGE_LIVENESS_LEDGER: ledgerDir,
      H2A_BRIDGE_LIVENESS_PROC: procRoot,
      H2A_BRIDGE_LIVENESS_SELF_PID: "100"
    }
  );
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout || "{}");
  assert.equal(out.hookSpecificOutput?.additionalContext, undefined);
});

test("CLI: silent when the check cannot decide (unknown != disconnected)", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const ledgerDir = join(root, "..", "ledger");
  // The hook's configured self pid has no entry, so its owning host is
  // unreadable and the verdict is unknown -> silent.
  const r = invokeCli(
    { session_id: "sess:cli-unknown", hook_event_name: "UserPromptSubmit" },
    {
      H2A_ROOT: root,
      H2A_BRIDGE_LIVENESS_LEDGER: ledgerDir,
      H2A_BRIDGE_LIVENESS_PROC: procRoot,
      H2A_BRIDGE_LIVENESS_SELF_PID: "999999"
    }
  );
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout || "{}");
  assert.equal(out.hookSpecificOutput?.additionalContext, undefined);
});

test("CLI: rate-limits repeated disconnected verdicts per session", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const ledgerDir = join(root, "..", "ledger");

  const env = {
    H2A_ROOT: root,
    H2A_BRIDGE_LIVENESS_LEDGER: ledgerDir,
    H2A_BRIDGE_LIVENESS_PROC: procRoot,
    H2A_BRIDGE_LIVENESS_SELF_PID: "100"
  };
  const payload = { session_id: "sess:cli-rate", hook_event_name: "UserPromptSubmit" };

  const first = invokeCli(payload, env);
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  assert.ok(firstOut.hookSpecificOutput?.additionalContext, "first call should emit the guided message");

  // Second call immediately after: rate-limited, silent.
  const second = invokeCli(payload, env);
  assert.equal(second.status, 0, second.stderr);
  const secondOut = JSON.parse(second.stdout || "{}");
  assert.equal(secondOut.hookSpecificOutput?.additionalContext, undefined);
});

test("CLI: rate-limit is scoped per session (a different session id still emits)", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const ledgerDir = join(root, "..", "ledger");

  const env = {
    H2A_ROOT: root,
    H2A_BRIDGE_LIVENESS_LEDGER: ledgerDir,
    H2A_BRIDGE_LIVENESS_PROC: procRoot,
    H2A_BRIDGE_LIVENESS_SELF_PID: "100"
  };

  const first = invokeCli({ session_id: "sess:rate-a", hook_event_name: "UserPromptSubmit" }, env);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(JSON.parse(first.stdout).hookSpecificOutput?.additionalContext, "session A should emit");

  // Same ledger, different session id: NOT rate-limited by A's entry.
  const other = invokeCli({ session_id: "sess:rate-b", hook_event_name: "UserPromptSubmit" }, env);
  assert.equal(other.status, 0, other.stderr);
  assert.ok(JSON.parse(other.stdout).hookSpecificOutput?.additionalContext, "session B should emit");

  // Session A again: rate-limited by its own earlier entry.
  const again = invokeCli({ session_id: "sess:rate-a", hook_event_name: "UserPromptSubmit" }, env);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout || "{}").hookSpecificOutput?.additionalContext, undefined);
});

test("CLI: SessionStart without hook_event_name defaults to SessionStart, not UserPromptSubmit", (t) => {
  const { procRoot, root } = singleSessionFixture(t);
  const ledgerDir = join(root, "..", "ledger");

  const r = invokeCli(
    { session_id: "sess:cli-start" },
    {
      H2A_ROOT: root,
      H2A_BRIDGE_LIVENESS_LEDGER: ledgerDir,
      H2A_BRIDGE_LIVENESS_PROC: procRoot,
      H2A_BRIDGE_LIVENESS_SELF_PID: "100"
    }
  );
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput?.hookEventName, "SessionStart");
});

test("CLI: always exits 0 on malformed stdin", () => {
  const r = spawnSync(process.execPath, [HOOK_PATH], {
    input: "not json at all {{{",
    encoding: "utf8",
    timeout: 5000
  });
  assert.equal(r.status, 0);
});

test("plugin hooks.json declares SessionStart and UserPromptSubmit for bridge-liveness", () => {
  const hooksPath = fileURLToPath(new URL("../hooks/hooks.json", import.meta.url));
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
  const events = Object.keys(hooks.hooks ?? {});
  assert.ok(events.includes("SessionStart"), "hooks.json must declare SessionStart");
  assert.ok(events.includes("UserPromptSubmit"), "hooks.json must declare UserPromptSubmit");
  const allCommands = JSON.stringify(hooks);
  assert.match(allCommands, /bridge-liveness/, "hooks.json must reference bridge-liveness.mjs");
});

test("claude plugin.json declares hooks path", () => {
  const pluginPath = fileURLToPath(new URL("../.claude-plugin/plugin.json", import.meta.url));
  const plugin = JSON.parse(readFileSync(pluginPath, "utf8"));
  assert.ok(plugin.hooks, "claude plugin.json must declare a hooks field");
  assert.match([plugin.hooks].flat().join(" "), /hooks\.json/);
});

test("hook source never reads the process environment file (/proc/<pid>/environ)", () => {
  const source = readFileSync(HOOK_PATH, "utf8");
  // No read of any process environment file: the string must not appear
  // in any readFileSync/readdirSync/lstatSync call path.
  const envReadPattern = new RegExp("(readFileSync|lstatSync|readdirSync)\\([^)]*environ");
  assert.ok(!envReadPattern.test(source), "bridge-liveness.mjs must not read /proc/<pid>/environ");
  assert.ok(!source.includes('"/proc/') && !source.includes("'/proc/"),
    "hook must not hardcode /proc paths (procRoot is injectable)");
});
