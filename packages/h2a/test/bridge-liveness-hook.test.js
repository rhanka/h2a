import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HOOK_PATH = fileURLToPath(new URL("../hooks/bridge-liveness.mjs", import.meta.url));

function invoke(payload, env = {}) {
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 5000
  });
}

test("bridge-liveness hook emits guided message when no bridge process is found", () => {
  // Use an isolated H2A_ROOT with no presence files and a PATH that cannot
  // find any h2a-bridge-shim process. The hook scans /proc for bridge
  // processes; in the test sandbox there are none.
  const root = join(process.cwd(), ".tmp", "bridge-liveness-red-1");
  mkdirSync(join(root, "presence"), { recursive: true });
  const r = invoke(
    { session_id: "sess:test-red-1", hook_event_name: "UserPromptSubmit" },
    { H2A_ROOT: root, H2A_BRIDGE_LIVENESS_LEDGER: join(root, "ledger") }
  );
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(
    out.hookSpecificOutput?.additionalContext ||
    out.additionalContext ||
    out.systemMessage,
    `expected a guided message, got: ${r.stdout}`
  );
  const msg =
    out.hookSpecificOutput?.additionalContext ?? out.additionalContext ?? out.systemMessage;
  assert.match(msg, /h2a MCP is disconnected/i);
  assert.match(msg, /\/reload-plugins/);
  rmSync(root, { recursive: true, force: true });
});

test("bridge-liveness hook is silent when a live bridge presence exists for this host", () => {
  const root = join(process.cwd(), ".tmp", "bridge-liveness-red-2");
  const presenceDir = join(root, "presence");
  mkdirSync(presenceDir, { recursive: true });
  // Write a live presence record for host=claude with our own pid.
  const presence = {
    sessionId: "sess:test-red-2",
    instance: "claude:test:red2",
    host: "claude",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    state: "live",
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: []
  };
  writeFileSync(join(presenceDir, "sess__test-red-2.json"), JSON.stringify(presence));
  const r = invoke(
    { session_id: "sess:test-red-2", hook_event_name: "UserPromptSubmit" },
    { H2A_ROOT: root, H2A_BRIDGE_LIVENESS_LEDGER: join(root, "ledger") }
  );
  assert.equal(r.status, 0, r.stderr);
  // Silent when healthy: no additionalContext, no systemMessage.
  const out = JSON.parse(r.stdout || "{}");
  assert.equal(out.hookSpecificOutput?.additionalContext, undefined);
  assert.equal(out.additionalContext, undefined);
  assert.equal(out.systemMessage, undefined);
  rmSync(root, { recursive: true, force: true });
});

test("bridge-liveness hook rate-limits: second call within window is silent", () => {
  const root = join(process.cwd(), ".tmp", "bridge-liveness-red-3");
  mkdirSync(join(root, "presence"), { recursive: true });
  const ledgerDir = join(root, "ledger");
  const env = { H2A_ROOT: root, H2A_BRIDGE_LIVENESS_LEDGER: ledgerDir };
  const payload = { session_id: "sess:test-red-3", hook_event_name: "UserPromptSubmit" };

  const first = invoke(payload, env);
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  const firstMsg =
    firstOut.hookSpecificOutput?.additionalContext ??
    firstOut.additionalContext ??
    firstOut.systemMessage;
  assert.ok(firstMsg, "first call should emit the guided message");

  // Second call immediately after: rate-limited, silent.
  const second = invoke(payload, env);
  assert.equal(second.status, 0, second.stderr);
  const secondOut = JSON.parse(second.stdout || "{}");
  assert.equal(secondOut.hookSpecificOutput?.additionalContext, undefined);
  assert.equal(secondOut.additionalContext, undefined);
  assert.equal(secondOut.systemMessage, undefined);
  rmSync(root, { recursive: true, force: true });
});

test("bridge-liveness hook always exits 0 (never blocks the host)", () => {
  // Even with garbage input, the hook must exit 0.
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
