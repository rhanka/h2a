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
 * Write a fake /proc/<pid> entry: stat (with ppid) and optionally cmdline.
 * stat format: pid (comm) state ppid ... — comm is parenthesised.
 */
function fakeProc(procRoot, pid, { ppid = 1, cmdline } = {}) {
  const dir = join(procRoot, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stat"), `${pid} (fixture) S ${ppid} 0 0 0\n`);
  if (cmdline !== undefined) {
    writeFileSync(join(dir, "cmdline"), cmdline);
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

test("connected when a live presence row's pid shares ancestry with the hook", (t) => {
  const { procRoot, root } = makeFixture(t);
  // Hook process tree: 100 (hook) -> 90 (host) -> 1
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  // Bridge process tree: 4242 (bridge) -> 90 (same host) -> 1
  fakeProc(procRoot, 4242, { ppid: 90, cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0" });
  writePresence(root, "sess__fixture.json", livePresence({ pid: 4242 }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
  assert.equal(result.reason, "live-presence");
});

test("disconnected when presence and /proc are readable but no own bridge exists", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 1 });
  // An unrelated process tree with no bridge.
  fakeProc(procRoot, 500, { ppid: 1, cmdline: "bash\0" });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
  assert.equal(result.reason, "no-live-bridge");
});

test("multi-session isolation: another session's live bridge does NOT mark this session connected", (t) => {
  const { procRoot, root } = makeFixture(t);
  // Hook process tree: 100 -> 90 -> 1
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  // A DIFFERENT host session: 7000 -> 6000 -> 1, with its own live bridge.
  fakeProc(procRoot, 6000, { ppid: 1 });
  fakeProc(procRoot, 7000, { ppid: 6000, cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0" });
  writePresence(root, "sess__other.json", livePresence({ pid: 7000, sessionId: "sess:other" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("non-Claude host: a codex host tree with its own live bridge is connected", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 4242, { ppid: 90, cmdline: "h2a\0registry-bridge\0serve\0--host\0codex\0" });
  writePresence(root, "sess__codex.json", livePresence({ pid: 4242, host: "codex" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
});

test("codex-named cwd is irrelevant: host is never guessed from path strings", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 4242, { ppid: 90, cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0" });
  writePresence(root, "sess__fixture.json", livePresence({ pid: 4242 }));

  // payload.cwd contains "codex" — must not change the verdict.
  const result = checkBridgeLiveness({
    root, procRoot, selfPid: 100, now: Date.now(),
    payload: { cwd: "/home/u/codex-demo", session_id: "sess:fixture" }
  });
  assert.equal(result.status, "connected");
});

test("direct-stdio mcp-serve bridge process is detected via /proc cmdline", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  // No presence row; the bridge is found by cmdline scan alone.
  fakeProc(procRoot, 4242, { ppid: 90, cmdline: "h2a\0mcp-serve\0--host\0claude\0" });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
  assert.equal(result.reason, "live-proc");
});

test("registry-bridge serve detected via /proc cmdline without presence", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 4242, { ppid: 90, cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0--host\0claude\0" });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "connected");
  assert.equal(result.reason, "live-proc");
});

test("unrelated process mentioning bridge words in argv does not match", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 1 });
  // "mcp-serve" as a substring of a longer token must not match.
  fakeProc(procRoot, 500, { ppid: 1, cmdline: "vim\0my-mcp-serve-notes.txt\0" });
  fakeProc(procRoot, 501, { ppid: 1, cmdline: "cat\0registry-bridge\0" }); // no "serve" arg

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("stale heartbeat presence row does not count as live", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 4242, { ppid: 90 });
  const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 min old
  writePresence(root, "sess__stale.json", livePresence({ pid: 4242, heartbeatAt: stale }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("closed state presence row does not count as live", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 4242, { ppid: 90 });
  writePresence(root, "sess__closed.json", livePresence({ pid: 4242, state: "closed" }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("mirrored presence row (remote pid) does not count as this session's bridge", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 4242, { ppid: 90 });
  writePresence(root, "sess__mirror.json", livePresence({ pid: 4242, mirroredAt: new Date().toISOString() }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("dead pid in presence row does not count as live", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  // pid 4242 has NO /proc entry (dead).
  writePresence(root, "sess__dead.json", livePresence({ pid: 4242 }));

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
  assert.equal(result.status, "disconnected");
});

test("unknown when presence dir is unreadable (silent, not disconnected)", (t) => {
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 1 });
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
  const { procRoot, root } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  // Another host session's bridge, different tree.
  fakeProc(procRoot, 6000, { ppid: 1 });
  fakeProc(procRoot, 7000, { ppid: 6000, cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0" });

  const result = checkBridgeLiveness({ root, procRoot, selfPid: 100, now: Date.now() });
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
  const { procRoot, root, ledgerDir } = makeFixture(t);
  // Fixture tree: hook pid 100 -> host 90 -> 1. No bridge anywhere.
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 500, { ppid: 1, cmdline: "bash\0" });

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
  const { procRoot, root, ledgerDir } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });
  fakeProc(procRoot, 4242, { ppid: 90, cmdline: "node\0/h2a/scripts/h2a-bridge-shim.mjs\0registry-bridge\0serve\0" });
  writePresence(root, "sess__fixture.json", livePresence({ pid: 4242 }));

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
  const { procRoot, root, ledgerDir } = makeFixture(t);
  // Empty fixture /proc: the hook's configured self pid has no entry, so
  // its ancestry is unreadable and the verdict is unknown -> silent.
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
  const { procRoot, root, ledgerDir } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 90 });
  fakeProc(procRoot, 90, { ppid: 1 });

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

test("CLI: SessionStart without hook_event_name defaults to SessionStart, not UserPromptSubmit", (t) => {
  const { procRoot, root, ledgerDir } = makeFixture(t);
  fakeProc(procRoot, 100, { ppid: 1 });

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
  assert.match(plugin.hooks, /hooks\.json/);
});

test("hook source never reads the process environment file (/proc/<pid>/environ)", () => {
  const source = readFileSync(HOOK_PATH, "utf8");
  // No read of any process environment file: the string must not appear
  // in any readFileSync/readdirSync/lstatSync call path.
  const envReadPattern = new RegExp("(readFileSync|lstatSync|readdirSync)\\([^)]*environ");
  assert.ok(!envReadPattern.test(source), "bridge-liveness.mjs must not read /proc/<pid>/environ");
  assert.ok(!source.includes('"/proc/'), "hook must not hardcode /proc paths (procRoot is injectable)");
});
