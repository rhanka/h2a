// Owner rc.10 requests:
// (1) `enroll` (two l) is the canonical remote-control verb; `enrol` stays a
//     backward-compatible alias with the same behaviour.
// (2) Remote control is ENABLED BY DEFAULT: no variable needed. Disabling is
//     explicit (`H2A_REMOTE_CONTROL=0`), and the kill switch keeps priority.
// Every case runs under a temporary store root and config dir derived from
// TMPDIR; no live state and no network.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { runCli, renderCliHelp, createMcpServer, createLocalStore } from "../dist/index.js";
import {
  runRemoteControlVerb,
  isRemoteControlEnabled,
  REMOTE_CONTROL_VERBS,
  REMOTE_CONTROL_GATED_VERBS,
  remoteLinkGate
} from "../dist/runtime/remote-agent/index.js";

function makeRoot() {
  const base = mkdtempSync(join(process.env.TMPDIR, "rc-enroll-"));
  const root = join(base, "store");
  const config = join(base, "config");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(config, { recursive: true, mode: 0o700 });
  return { base, root, config };
}

function captureStreams() {
  let stdout = "";
  let stderr = "";
  return {
    streams: {
      stdout: { write: (c) => void (stdout += c) },
      stderr: { write: (c) => void (stderr += c) },
      cwd: () => process.cwd()
    },
    out: () => stdout,
    err: () => stderr
  };
}

test("enroll is the canonical verb; enrol is not listed as canonical", () => {
  assert.equal(REMOTE_CONTROL_VERBS.includes("enroll"), true);
  assert.equal(REMOTE_CONTROL_VERBS.includes("enrol"), false);
  assert.equal(REMOTE_CONTROL_GATED_VERBS.includes("enroll"), true);
  assert.equal(REMOTE_CONTROL_GATED_VERBS.includes("enrol"), false);
});

test("remote enroll and the remote enrol alias reach the same service", () => {
  const dirs = makeRoot();
  try {
    const env = { XDG_CONFIG_HOME: dirs.config };
    for (const [typed, confirm] of [["enroll", "enroll"], ["enrol", "enrol"], ["enrol", "enroll"]]) {
      const r = runRemoteControlVerb(typed, { root: dirs.root, env, isInteractive: true, confirm });
      assert.equal(r.ok, true, `${typed} --confirm ${confirm}: ${JSON.stringify(r)}`);
      assert.equal(r.verb, "enroll");
    }
    const gated = runRemoteControlVerb("enrol", { root: dirs.root, env, isInteractive: false, confirm: "enrol" });
    assert.equal(gated.ok, false);
    assert.equal(gated.reason, "terminal-gate");
    assert.match(gated.message, /--confirm enroll/);
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("CLI accepts remote enroll and remote enrol (terminal gate, never unknown subcommand)", async () => {
  const dirs = makeRoot();
  try {
    for (const verb of ["enroll", "enrol"]) {
      const { streams, err } = captureStreams();
      const rc = await runCli(["remote", verb, "--root", dirs.root], streams, { env: { XDG_CONFIG_HOME: dirs.config } });
      assert.equal(rc, 1);
      assert.doesNotMatch(err(), /unknown subcommand/);
      assert.match(err(), /h2a remote enroll: requires an interactive terminal/);
    }
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("remote control is enabled with no variable; only an explicit off value disables it", () => {
  assert.equal(isRemoteControlEnabled({}), true);
  assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "" }), true);
  assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "1" }), true);
  for (const off of ["0", "false", "off", "no", " OFF "]) {
    assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: off }), false, `${JSON.stringify(off)} must disable`);
  }
});

test("remote status answers ok with no variable and refuses with H2A_REMOTE_CONTROL=0", async () => {
  const dirs = makeRoot();
  try {
    const on = captureStreams();
    const rcOn = await runCli(["remote", "status", "--root", dirs.root], on.streams, { env: { XDG_CONFIG_HOME: dirs.config } });
    const parsedOn = JSON.parse(on.out());
    assert.equal(parsedOn.ok, true, on.out());
    assert.equal(rcOn, 0);

    const off = captureStreams();
    const rcOff = await runCli(["remote", "status", "--root", dirs.root], off.streams, {
      env: { XDG_CONFIG_HOME: dirs.config, H2A_REMOTE_CONTROL: "0" }
    });
    const parsedOff = JSON.parse(off.out());
    assert.equal(rcOff, 1);
    assert.equal(parsedOff.reason, "remote-control-disabled");
    assert.match(parsedOff.message, /H2A_REMOTE_CONTROL=0/);
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("h2a_remote_status MCP tool works with no variable set", async () => {
  const dirs = makeRoot();
  const prev = process.env.H2A_REMOTE_CONTROL;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  delete process.env.H2A_REMOTE_CONTROL;
  process.env.XDG_CONFIG_HOME = dirs.config;
  try {
    const server = createMcpServer({ root: dirs.root, store: createLocalStore({ root: dirs.root }) });
    const status = await server.callTool("h2a_remote_status", {});
    assert.equal(status.error, undefined, JSON.stringify(status));
    assert.equal(status.ok, true);
  } finally {
    if (prev === undefined) delete process.env.H2A_REMOTE_CONTROL;
    else process.env.H2A_REMOTE_CONTROL = prev;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("the kill switch still wins over the default-on flag", () => {
  const dirs = makeRoot();
  try {
    assert.equal(remoteLinkGate(dirs.root, {})(), undefined, "default on: the link may be used");
    assert.equal(remoteLinkGate(dirs.root, { H2A_REMOTE_OFF: "1" })(), "killed");
    assert.equal(remoteLinkGate(dirs.root, { H2A_REMOTE_CONTROL: "1", H2A_REMOTE_OFF: "1" })(), "killed");
    assert.equal(remoteLinkGate(dirs.root, { H2A_REMOTE_CONTROL: "0" })(), "remote-control-disabled");
    const killed = runRemoteControlVerb("kill", { root: dirs.root, env: {} });
    assert.equal(killed.ok, true);
    assert.equal(remoteLinkGate(dirs.root, {})(), "killed", "the kill flag file wins with no variable");
    const status = runRemoteControlVerb("status", { root: dirs.root, env: { H2A_REMOTE_OFF: "1" } });
    assert.equal(status.kill, true);
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("help lists remote enroll with no variable and never shows enrol as canonical", () => {
  const help = renderCliHelp({});
  assert.match(help, /h2a remote enroll \[--root <path>\] \[--confirm enroll\]/);
  assert.doesNotMatch(help, /h2a remote enrol\b/);
  assert.doesNotMatch(help, /needs H2A_REMOTE_CONTROL=1/);
  assert.doesNotMatch(renderCliHelp({ H2A_REMOTE_CONTROL: "0" }), /h2a remote enroll/);
});
