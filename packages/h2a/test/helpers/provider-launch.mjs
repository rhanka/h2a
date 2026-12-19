import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { directProvider } from "@sentropic/h2a-runtime/provider-evidence";

const [, helper, mode, profile] = process.argv;
const socketPath = process.env.H2A_NATIVE_SOCKET;
if (mode === "verify") {
  process.stdout.write(JSON.stringify(directProvider(process.env.H2A_ROOT, "fixture") ?? null));
} else if (!mode.startsWith("tmux") && !process.argv[4]) {
  // Serve a private real PTY while the launcher blocks in its synchronous client.
  const { NativeTerminalHost } = await import("../../../h2a-runtime/dist/native-terminal/host.js");
  const { startNativeTerminalHostServer } = await import("../../../h2a-runtime/dist/native-terminal/server.js");
  const { nodePtySpawner, nativePtyRequirements } = await import("../../../h2a-runtime/dist/pty.js");
  const host = new NativeTerminalHost({ generation: "fixture", socketPath, spawner: nativePtyRequirements().ok ? nodePtySpawner : scriptPty,
    registryPath: join(process.cwd(), "registry.json"), replayBytesPerSession: 65536 });
  const server = await startNativeTerminalHostServer({ socketPath, host });
  try {
    const child = await promisify(execFile)(process.execPath, [helper, mode, profile, "launch"], { timeout: 12000 });
    process.stdout.write(child.stdout);
  } finally {
    await host.forceStopAll("SIGKILL");
    await server.close();
  }
} else {
  const cwd = process.cwd();
  const cliArgs = mode === "tmux-shell-exec" ? ["-c", "read -r ignored"] : ["fixture-arg"];
  const args = [profile, join(cwd, profile), cwd, cliArgs, "fixture"];
  const metadata = { sessionClass: "human", terminateOnAgentExit: mode.endsWith("-exec") };
  async function waitFor(file) {
    const deadline = performance.now() + 5000;
    while (!existsSync(file) && performance.now() < deadline) await delay(20);
    assert.ok(existsSync(file), "provider did not publish " + file);
  }
  let leader, pane;
  if (mode.startsWith("tmux")) {
    const { startLocalSession, localSessionPanePid } = await import("../../../h2a-runtime/dist/tmux.js");
    pane = startLocalSession(...args, "remote", metadata).agentPane;
    leader = localSessionPanePid(pane);
    if (["tmux-timeout", "tmux-binary-exec", "tmux-shell-exec"].includes(mode)) {
      process.stdout.write(JSON.stringify({ leader }));
      process.exit(0);
    }
    await waitFor("ready");
    execFileSync("tmux", ["send-keys", "-t", pane, "verify", "Enter"]);
  } else {
    const { startNativeSession, startNativeSessionSingleShot, nativeSendKeysLiteral } =
      await import("../../../h2a-runtime/dist/native-host.js");
    const launch = mode === "single-shot" ? startNativeSessionSingleShot : startNativeSession;
    const session = await launch(...args, metadata);
    leader = session.pid;
    await waitFor("ready");
    assert.ok(nativeSendKeysLiteral(session.name, "verify\r", socketPath));
  }
  await waitFor("result");
  const result = JSON.parse(readFileSync("result", "utf8"));
  assert.ok(result.proof, "missing direct parent evidence after launch");
  process.stdout.write(JSON.stringify({ leader, pane, ...result }));
}

// Unbuilt node-pty trees can still exercise the host, PTY, foreground reader and
// launcher wrappers via util-linux script. Its shell stays as the PTY guardian.
function scriptPty({ command, args, cwd, env, cols, rows }) {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const line = [command, ...args].map(quote).join(" ") + "; exit $?";
  const child = spawn("script", ["-qec", line, "/dev/null"], { cwd, env });
  const children = "/proc/" + child.pid + "/task/" + child.pid + "/children";
  const deadline = performance.now() + 2000;
  let pid;
  while (!(pid = Number(readFileSync(children, "utf8")))) {
    assert.ok(performance.now() < deadline, "script did not start the PTY");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  return {
    pid, pgid: pid, cols, rows, resize() {},
    write(data) { child.stdin.write(data); },
    kill(signal) { process.kill(-pid, signal); },
    onData(cb) {
      child.stdout.setEncoding("utf8").on("data", cb);
      return { dispose: () => child.stdout.off("data", cb) };
    },
    onExit(cb) {
      const exit = exitCode => cb({ exitCode });
      child.once("exit", exit);
      return { dispose: () => child.off("exit", exit) };
    },
  };
}
