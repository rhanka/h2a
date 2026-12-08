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
  readVibeGateTimeout,
  readyVibeGate,
  resolveVibeGate,
  vibeGateCommand,
  vibeGateRefusal,
} from "../dist/runtime/vibe-gate.js";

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
  const argv = ["--prompt-file", "/fictional/run/prompt", "--workdir", "/fictional/lane"];
  assert.equal(resolveVibeGate({}, join(root, "absent.json")), undefined);
  assert.deepEqual(vibeGateCommand(undefined, "vibe", argv), { command: "vibe", args: argv });
});

test("the gate path is configurable by VIBE_GATE, mirroring the AGY_ naming", (t) => {
  const root = scratch(t);
  assert.equal(VIBE_GATE_ENV, "VIBE_GATE");
  assert.equal(resolveVibeGate({ [VIBE_GATE_ENV]: "/fictional/janitor/vibe-gate.sh" }, join(root, "absent.json")),
    "/fictional/janitor/vibe-gate.sh");
});

test("the h2a config key carries the gate and the environment wins over it", (t) => {
  const root = scratch(t);
  configHome(t, root, { vibeGate: "/fictional/config/vibe-gate.sh" });
  assert.equal(getH2aConfig().vibeGate, "/fictional/config/vibe-gate.sh");
  assert.equal(resolveConfigPath(), join(root, ".config", "sentropic", "h2a", "config.json"));
  assert.equal(resolveVibeGate({}, resolveConfigPath()), "/fictional/config/vibe-gate.sh");
  assert.equal(resolveVibeGate({ [VIBE_GATE_ENV]: "/fictional/env/vibe-gate.sh" }, resolveConfigPath()),
    "/fictional/env/vibe-gate.sh");
  // An unreadable config means "no gate": a launch is never blocked by it.
  assert.equal(resolveVibeGate({}, join(root, "absent.json")), undefined);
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
  assert.equal(readyVibeGate(fakeGate(root, "exit 0")).status, "fifo");
  const refused = readyVibeGate(join(root, "absent-gate.sh"));
  assert.equal(refused.status, "refused");
  assert.match(refused.reason, /does not exist/);
  const inert = join(root, "inert.sh");
  writeFileSync(inert, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
  assert.equal(readyVibeGate(inert).status, "refused");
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

test("exit 75 is the gate's wait timeout, typed as vibe-gate-timeout and never retried", () => {
  assert.equal(VIBE_GATE_TIMEOUT_EXIT, 75);
  assert.equal(VIBE_GATE_TIMEOUT_CODE, "vibe-gate-timeout");
  assert.equal(readVibeGateTimeout(75), true);
  for (const code of [0, 1, 2, 74, 76, null, undefined]) assert.equal(readVibeGateTimeout(code), false);

  const refusal = vibeGateRefusal("fictional-lane", "/fictional/janitor/vibe-gate.sh");
  assert.equal(refusal.kind, "h2a.run.failure");
  assert.equal(refusal.state, "not-started");
  assert.equal(refusal.code, VIBE_GATE_TIMEOUT_CODE);
  assert.equal(refusal.launchId, "fictional-lane");
  assert.equal(refusal.retrySafe, false);
  assert.match(refusal.error, /waited past its timeout/);
});
