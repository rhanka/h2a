import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { qualifiedEnvironment } from "./helpers/qual-env.js";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "claude-mail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("claude_never_builds_a_driver_with_stale_flags_or_targets", async t => {
  // Observe construction separately from arming. Even on RED no driver can
  // reach a terminal. A legacy activation proves the spies are connected.
  const drive = new URL("../dist/runtime/drive/index.js", import.meta.url).href;
  const spy = "data:text/javascript," + encodeURIComponent(`
    export * from "${drive}";
    export const calls = [];
    const factory = name => () => {
      calls.push(name);
      return { drive() { calls.push("drive"); return false; } };
    };
    export const localTmuxDriver = factory("tmux");
    export const nativeBackchannelDriver = factory("native");
    export const loggingDriver = factory("logging");
  `);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./runtime/drive/index.js" && context.parentURL.endsWith("/cli.js"))
        return { shortCircuit: true, url: spy };
      return next(specifier, context);
    }
  });
  t.after(() => hook.deregister());
  const { runMcpServe } = await import("../dist/cli.js");
  const { calls } = await import(spy);
  for (const [host, wake] of [["codex", "auto"], ["claude", "auto"], ["claude", "native"],
    ["claude", "local-tmux"], ["claude", "logging"]]) {
    const dir = scratch(t);
    const env = { ...qualifiedEnvironment(dir), TMUX: join(dir, "fake.sock") + ",123,0", TMUX_PANE: "%7",
      ...(host === "claude" ? { CLAUDE_CODE_SESSION_ID: "fixture-mail" } : {}),
      ...(wake === "native" || wake === "auto" ? {
        H2A_NATIVE_SOCKET: join(dir, "native.sock"), H2A_NATIVE_PTY_SESSION: "fixture", H2A_NATIVE_TARGET_SESSION: "fixture"
      } : {}) };
    const stdin = new PassThrough(), stderr = new PassThrough();
    let log = "";
    stderr.on("data", chunk => { log += chunk; });
    const serving = runMcpServe({ host, wake, root: join(dir, "bus"), "auto-open": "true" },
      { env, cwd: () => dir, stdin, stdout: new PassThrough(), stderr });
    try {
      const deadline = Date.now() + 8000;
      while (!log.includes("identity ready") && Date.now() < deadline) await delay(10);
      assert.match(log, /identity ready/, log);
      assert.deepEqual(calls.splice(0), host === "codex" ? ["native", "tmux"] : [], wake);
      if (host === "claude") assert.doesNotMatch(log, /inbox-wake armed|drive\[/);
    } finally {
      stdin.end();
      await serving;
    }
  }
});

test("repair_preserves_upgrade_and_legacy_939", async t => {
  const { centralResidueReport } = await import("../dist/runtime/mcp-central-operator.js");
  const { provisionBridgeLock } = await import("../dist/registry/bridge-lock.js");
  const { installBridgeEntry, renderBridgeEntry } = await import("../dist/registry/host-bootstrap.js");
  const dir = scratch(t);
  const configPath = join(dir, ".mcp.json"), lockPath = join(dir, "bridge.lock.json");
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  const stale = { command: "h2a", args: ["registry-bridge", "serve", "--host", "claude", "--profile", "default",
    "--wake", "auto", "--auto-open", "--auto-upgrade", "--lock", lockPath] };
  writeFileSync(configPath, JSON.stringify({ mcpServers: { h2a: stale } }));
  installBridgeEntry({ host: "claude", configPath, lockPath });
  const expected = renderBridgeEntry("claude", { lockPath }).entry.h2a;
  assert.deepEqual(read(configPath).mcpServers.h2a, expected);
  assert.deepEqual(expected.args, stale.args.filter(arg => !["--wake", "auto"].includes(arg)));
  const defaultLock = join(dir, "default.lock.json");
  provisionBridgeLock(defaultLock);
  assert.deepEqual(read(defaultLock).bridge.args, expected.args.slice(0, -2));

  const codexConfig = join(dir, "codex.json");
  for (const upgrade of [[], ["--auto-upgrade"]]) {
    const args = ["mcp-central-connect", "--wake", "native", ...upgrade];
    for (const file of [configPath, codexConfig])
      writeFileSync(file, JSON.stringify({ mcpServers: { h2a: { command: "h2a", args } } }));
    const report = centralResidueReport(dir, join(dir, "absent"), { repair: true, codexConfig });
    assert.equal(report.repairedCount, 2);
    assert.deepEqual(read(configPath).mcpServers.h2a.args, ["mcp-serve", "--auto-open", "--host", "claude", ...upgrade]);
    assert.deepEqual(read(codexConfig).mcpServers.h2a.args, ["mcp-serve", "--auto-open", "--host", "codex", ...upgrade, "--wake", "auto"]);
  }
});
