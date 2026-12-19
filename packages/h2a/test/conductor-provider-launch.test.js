import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const helper = fileURLToPath(new URL("./helpers/provider-launch.mjs", import.meta.url));
const tmux = process.platform === "linux" && spawnSync("tmux", ["-V"]).status === 0;

for (const mode of ["tmux", "tmux-exec", "tmux-binary-exec", "tmux-shell-exec", "tmux-timeout", "native", "native-exec", "single-shot"]) {
  const local = mode.startsWith("tmux");
  test(`provider evidence through delayed ${mode} launcher`, { skip: local ? !tmux : process.platform !== "linux" }, t => {
    const cwd = mkdtempSync(join(tmpdir(), "pl-"));
    const profile = mode === "single-shot" ? "codex" : "claude";
    const env = {
      PATH: [cwd, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
      HOME: cwd, TMPDIR: cwd, TMUX_TMPDIR: cwd, SHELL: "/bin/bash", TERM: "xterm-256color",
      XDG_RUNTIME_DIR: cwd, XDG_CONFIG_HOME: cwd, XDG_STATE_HOME: cwd, REMOTE_CLI_CONFIG_HOME: cwd,
      H2A_NATIVE_SOCKET: join(cwd, "nt.sock"), H2A_ROOT: join(cwd, "store"),
    };
    // Simulate slow login initialization while the pane/PTY already exists.
    writeFileSync(join(cwd, ".bash_profile"), mode === "tmux-timeout"
      ? "read -r ignored < /dev/tty\n" : "read -r -t 0.4 ignored < /dev/tty || :\n");
    // The single-shot wrapper also starts a presence reader. Keep it entirely local.
    writeFileSync(join(cwd, "h2a"), "#!/bin/sh\nexec cat >/dev/null\n", { mode: 0o700 });
    const entry = join(cwd, profile);
    if (mode === "tmux-binary-exec") copyFileSync("/bin/grep", entry);
    else if (mode === "tmux-shell-exec") symlinkSync("/bin/bash", entry);
    else writeFileSync(entry, `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("ready", "");
createInterface({ input: process.stdin }).once("line", () => {
  const proof = execFileSync(process.execPath, [${JSON.stringify(helper)}, "verify"]);
  writeFileSync("pending", JSON.stringify({ pid: process.pid, proof: JSON.parse(proof) }));
  renameSync("pending", "result");
});
`, { mode: 0o700 });
    const options = { cwd, env, timeout: 15000, encoding: "utf8" };
    t.after(() => {
      if (local) spawnSync("tmux", ["kill-server"], options);
      rmSync(cwd, { recursive: true, force: true });
    });
    const result = execFileSync(process.execPath, [helper, mode, profile], options);
    const launches = join(env.H2A_ROOT, "provider-launches");
    if (mode === "tmux-timeout" || mode === "tmux-shell-exec") {
      const { leader } = JSON.parse(result);
      assert.match(readlinkSync(`/proc/${leader}/exe`), /\/bash$/);
      assert.equal(existsSync(join(cwd, "ready")), false);
      assert.equal(existsSync(launches), false);
      return;
    }
    if (mode === "tmux-binary-exec") {
      const { leader } = JSON.parse(result);
      assert.equal(readlinkSync(`/proc/${leader}/exe`), entry);
      assert.deepEqual(readFileSync(`/proc/${leader}/cmdline`, "utf8").split("\0"), [entry, "fixture-arg", ""]);
      const files = readdirSync(launches);
      assert.equal(files.length, 1);
      const launch = JSON.parse(readFileSync(join(launches, files[0]), "utf8"));
      assert.equal(launch.exe, entry);
      assert.equal(launch.agentProcessIdentity.pid, leader);
      assert.equal(launch.agentProcessIdentity.startTime, Number(launch.leaderBirth));
      return;
    }
    const { leader, pid, proof, pane } = JSON.parse(result);
    assert.equal(proof.agentProcessIdentity.pid, pid);
    assert.equal(proof.leader, leader);
    assert.equal(proof.pane, pane);
    assert.equal(proof.host, profile);
    if (mode === "tmux-exec") {
      assert.equal(pid, leader);
      assert.equal(proof.agentProcessIdentity.startTime, Number(proof.leaderBirth));
    } else assert.notEqual(pid, leader);
  });
}
