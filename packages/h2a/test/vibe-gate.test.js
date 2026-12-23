import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getH2aConfig,
  resolveConfigPath,
} from "@sentropic/h2a-runtime";
import {
  VIBE_GATE_ENV,
  VIBE_GATE_TIMEOUT_CODE,
  VIBE_GATE_TIMEOUT_EXIT,
  readyVibeGate,
  resolveVibeGate,
  vibeGateCommand,
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/vibe-gate";

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), ".tmp-vibe-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A fake gate script under a temp dir: records the wrapped argv it receives. */
function fakeGate(root, body) {
  const path = join(root, "vibe-gate.sh");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(root, "argv")}'\n${body}\n`, { mode: 0o700 });
  return path;
}

function configHome(t, root, h2a) {
  const canonical = join(root, ".config", "sentropic", "h2a");
  mkdirSync(canonical, { recursive: true });
  writeFileSync(join(canonical, "config.json"), JSON.stringify({ h2a }));
  const previous = process.env.REMOTE_CLI_CONFIG_HOME;
  process.env.REMOTE_CLI_CONFIG_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.REMOTE_CLI_CONFIG_HOME;
    else process.env.REMOTE_CLI_CONFIG_HOME = previous;
  });
}

test("no gate configured keeps the current behaviour byte-for-byte", (t) => {
  const root = scratch(t);
  configHome(t, root, {});
  const argv = ["--prompt-file", "/fictional/run/prompt", "--workdir", "/fictional/lane"];
  assert.equal(resolveVibeGate({}), undefined);
  assert.deepEqual(vibeGateCommand(undefined, "vibe", argv), { command: "vibe", args: argv });
});

test("the gate path is configurable by VIBE_GATE, mirroring the AGY_ naming", () => {
  assert.equal(VIBE_GATE_ENV, "VIBE_GATE");
  assert.equal(resolveVibeGate({ [VIBE_GATE_ENV]: "/fictional/janitor/vibe-gate.sh" }), "/fictional/janitor/vibe-gate.sh");
});

test("the h2a config key carries the gate and the environment wins over it", (t) => {
  const root = scratch(t);
  configHome(t, root, { vibeGate: "/fictional/config/vibe-gate.sh" });
  assert.equal(getH2aConfig().vibeGate, "/fictional/config/vibe-gate.sh");
  assert.equal(resolveConfigPath(), join(root, ".config", "sentropic", "h2a", "config.json"));
  const home = { REMOTE_CLI_CONFIG_HOME: root };
  assert.equal(resolveVibeGate(home), "/fictional/config/vibe-gate.sh");
  assert.equal(resolveVibeGate({ ...home, [VIBE_GATE_ENV]: "/fictional/env/vibe-gate.sh" }), "/fictional/env/vibe-gate.sh");
  assert.equal(resolveVibeGate({ ...home, [VIBE_GATE_ENV]: "  " }), "/fictional/config/vibe-gate.sh");
});

test("the gate wraps the exact Vibe argv, the prompt path but never its content", () => {
  const argv = ["--prompt-file", "/fictional/run/prompt", "--auto-approve", "--output", "streaming", "--time-limit", "3600"];
  assert.deepEqual(vibeGateCommand("/fictional/janitor/vibe-gate.sh", "vibe", argv), {
    command: "/fictional/janitor/vibe-gate.sh",
    args: ["vibe", ...argv],
  });
  assert.deepEqual(vibeGateCommand("/fictional/janitor/vibe-gate.sh", "vibe", argv).args, ["vibe", ...argv]);
});

test("a ready gate is an executable regular file under a temp dir", (t) => {
  const root = scratch(t);
  assert.equal(readyVibeGate(fakeGate(root, "exit 0")).reason, undefined);
  assert.match(readyVibeGate(join(root, "absent-gate.sh")).reason, /not an executable file/);
  const inert = join(root, "inert.sh");
  writeFileSync(inert, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
  assert.match(readyVibeGate(inert).reason, /not an executable file/);
});

test("an executable directory is refused as a gate, with the same reason", (t) => {
  // X_OK alone accepts a traversable directory: the check passed and the spawn
  // then failed after the run tree existed. Only a regular file is a gate.
  const root = scratch(t);
  const directory = join(root, "gate-directory");
  mkdirSync(directory, { mode: 0o700 });
  assert.equal(readyVibeGate(directory).reason, readyVibeGate(join(root, "absent-gate.sh")).reason);
  assert.match(readyVibeGate(directory).reason, /not an executable file/);
});

test("each Vibe command is handed to the gate unchanged, one lane at a time", (t) => {
  const root = scratch(t);
  const gate = fakeGate(root, "exit 0");
  const argv = ["--prompt-file", join(root, "prompt"), "--workdir", root];
  const wrapped = vibeGateCommand(gate, "vibe", argv);
  assert.equal(wrapped.command, gate);
  assert.deepEqual(wrapped.args, ["vibe", ...argv]);
  assert.equal(readFileSync(gate, "utf8").split("\n")[0], "#!/bin/sh");
});

test("exit 75 is the gate's wait timeout, typed as vibe-gate-timeout", () => {
  assert.equal(VIBE_GATE_TIMEOUT_EXIT, 75);
  assert.equal(VIBE_GATE_TIMEOUT_CODE, "vibe-gate-timeout");
});
