import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const drive = new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/drive/index.js", import.meta.url).href;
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
      if (specifier === "@sentropic/cluster-mesh/workstation/local/h2a/runtime/drive/index" && context.parentURL.endsWith("/cli.js"))
        return { shortCircuit: true, url: spy };
      return next(specifier, context);
    }
  });
  t.after(() => hook.deregister());
  const { runMcpServe } = await import("../dist/cli.js");
  const { calls } = await import(spy);
  const { captureCentralAttachment } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context");
  for (const [host, wake] of [["codex", "auto"], ["claude", "auto"], ["claude", "native"],
    ["claude", "local-tmux"], ["claude", "logging"]]) {
    const dir = scratch(t);
    // Allow only the unrelated launch-time session name lookup for delegation.
    const probe = join(dir, "unexpected-tmux");
    writeFileSync(join(dir, "tmux"), `#!/bin/sh
[ "$1" = display-message ] && [ "$5" = '#{session_name}' ] && exit 1
echo "$@" >> "$PROBE"
exit 1
`, { mode: 0o700 });
    const env = { ...qualifiedEnvironment(dir), PATH: dir + ":" + process.env.PATH, PROBE: probe,
      TMUX: join(dir, "fake.sock") + ",123,0", TMUX_PANE: "%7",
      ...(host === "claude" ? { CLAUDE_CODE_SESSION_ID: "fixture-mail" } : {}),
      // The Codex control needs an unassigned PTY to exercise the auto chain.
      ...(host === "claude" && (wake === "native" || wake === "auto") ? {
        H2A_NATIVE_SOCKET: join(dir, "native.sock"), H2A_NATIVE_PTY_SESSION: "fixture", H2A_NATIVE_TARGET_SESSION: "fixture"
      } : {}) };
    const stdin = new PassThrough(), stderr = new PassThrough();
    let log = "", server;
    stderr.on("data", chunk => { log += chunk; });
    const flags = { host, wake, root: join(dir, "bus"), "auto-open": "true" };
    const context = captureCentralAttachment(flags.root, dir, flags, env);
    assert.equal(context.flags.wake, host === "claude" ? undefined : wake);
    const serving = runMcpServe(flags, { env, cwd: () => dir, stdin, stdout: new PassThrough(), stderr,
      onServer(value) { server = value; } });
    try {
      const deadline = Date.now() + 8000;
      while (!log.includes("identity ready") && Date.now() < deadline) await delay(10);
      assert.match(log, /identity ready/, log);
      assert.deepEqual(calls.splice(0), host === "codex" ? ["native", "tmux"] : [], wake);
      if (host === "claude") {
        const status = JSON.parse((await server.callTool("h2a_identity_status", {})).content[0].text);
        const sent = await server.callTool("h2a_send", { to: status.instance, message: "fixture" });
        assert.ok(sent.envelope, sent.error);
        assert.equal(sent.envelope.signatures[0].by, status.instance);
        server.notifications.tick();
        const after = JSON.parse((await server.callTool("h2a_identity_status", {})).content[0].text);
        assert.equal(after.inbox.pending, 1);
        assert.deepEqual(calls, []);
        assert.equal(existsSync(probe), false);
        assert.doesNotMatch(log, /inbox-wake armed|drive\[/);
      }
    } finally {
      stdin.end();
      await serving;
    }
  }
});

test("repair_preserves_upgrade_and_legacy_939", async t => {
  const { centralResidueReport } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator");
  const { provisionBridgeLock, rotateBridgeLock } = await import("@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock");
  const { installBridgeEntry, renderBridgeEntry } = await import("@sentropic/cluster-mesh/workstation/local/h2a/registry/host-bootstrap");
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

  const oldLock = read(defaultLock);
  oldLock.bridge.args = stale.args.filter(arg => arg !== "--auto-upgrade");
  writeFileSync(defaultLock, JSON.stringify(oldLock));
  assert.equal(rotateBridgeLock({ lockPath: defaultLock }).rotated, true);
  assert.deepEqual(read(defaultLock).bridge.args, expected.args.filter(arg => arg !== "--auto-upgrade"));
  assert.equal(rotateBridgeLock({ lockPath: defaultLock }).rotated, false);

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
