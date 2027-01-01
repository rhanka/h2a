// `h2a remote on --all` / `off --all`: cluster-mesh lists, asks and writes; h2a
// parses the line, calls it once and prints its message unchanged. The verb is
// a fake here: no test contacts an agent or reads the real state.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runCli, runRemoteSessionVerb } from "../dist/cli.js";
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from "../dist/index.js";
import { setShareOptIn } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/share-allowlist";
import { nativeCatalogueSid } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/wire-ids";

const SHARED = "Shared 30 sessions (21 with their conversation). Already shared: 4.\nLeft out: essai (stopped one by one)";

function capture() {
  let out = "", err = "";
  return {
    streams: { stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } },
    out: () => out,
    err: () => err
  };
}

function tempRoot(t) {
  const root = mkdtempSync(join(process.env.TMPDIR, "remote-share-all-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function run(t, verb, args, result, owner = true) {
  const root = tempRoot(t);
  const env = { H2A_REMOTE_CONTROL: "1", HOME: root };
  const calls = [];
  const io = capture();
  const code = await runRemoteSessionVerb(verb, ["remote", verb, ...args, "--root", root], {}, io.streams, {
    env,
    configDir: root,
    ownerTerminal: () => owner,
    runVerb: async (...call) => {
      calls.push(call);
      return result;
    }
  });
  return { code, calls, out: io.out(), err: io.err(), base: { root, configDir: root, env } };
}

test("a confirmed on needs the owner terminal, the preview does not", async t => {
  const done = { ok: true, message: "done" };
  for (const args of [["--all", "--confirm", "on"], ["sid", "--confirm", "on"]]) {
    const refused = await run(t, "on", args, done, false);
    assert.equal(refused.code, 1);
    assert.equal(refused.calls.length, 0);
    assert.equal(refused.err, "h2a remote on: remote-terminal-required\n");
  }
  // The in-process dispatcher has the same check.
  const root = tempRoot(t), io = capture();
  assert.equal(await runCli(["remote", "on", "sid", "--confirm", "on", "--root", root], io.streams,
    { env: { H2A_REMOTE_CONTROL: "1", HOME: root }, ownerTerminal: () => false }), 1);
  assert.equal(io.err(), "h2a remote on: remote-terminal-required\n");
  const preview = await run(t, "on", ["--all"], done, false);
  assert.equal(preview.code, 0);
  assert.equal(preview.calls.length, 1);
});

test("on --all --confirm on --live-chat calls the verb once, without a session", async t => {
  const r = await run(t, "on", ["--all", "--confirm", "on", "--live-chat"], { ok: true, verb: "on", all: true, message: SHARED });
  assert.deepEqual(r.calls, [["on", { ...r.base, confirm: "on", liveChat: true, all: true }]]);
  assert.deepEqual([r.code, r.out, r.err], [0, `${SHARED}\n`, ""]);
});

test("on --all without --confirm prints the list the verb returns and exits 0", async t => {
  const message = "34 sessions would be shared.\nNothing changed.";
  const r = await run(t, "on", ["--all"], { ok: true, verb: "on", all: true, message });
  assert.deepEqual(r.calls, [["on", { ...r.base, liveChat: false, all: true }]]);
  assert.deepEqual([r.code, r.out, r.err], [0, `${message}\n`, ""]);
});

test("on --all with a wrong --confirm value calls nothing and exits 1", async t => {
  for (const value of ["yes", "ON", "up", ""]) {
    const r = await run(t, "on", ["--all", "--confirm", value], { ok: true, verb: "on", all: true, message: "unreachable" });
    assert.deepEqual([r.code, r.calls, r.out], [1, [], ""]);
    assert.match(r.err, /nothing was shared/);
  }
});

test("off --all calls the verb once, without a session", async t => {
  const message = "Stopped sharing 34 sessions.";
  const r = await run(t, "off", ["--all"], { ok: true, verb: "off", all: true, enforcement: "committed", message });
  assert.deepEqual(r.calls, [["off", { ...r.base, liveChat: false, all: true }]]);
  assert.deepEqual([r.code, r.out, r.err], [0, `${message}\n`, ""]);
});

test("a refused --all prints its message on stderr and exits 1", async t => {
  for (const [verb, message] of [
    ["on", "h2a remote on: nothing was shared."],
    ["off", "h2a remote off: first line\nsecond line"]
  ]) {
    const r = await run(t, verb, ["--all"], { ok: false, verb, all: true, reason: "refused", message });
    assert.equal(r.calls.length, 1);
    assert.deepEqual([r.code, r.out, r.err], [1, "", `${message}\n`]);
  }
});

test("off --all exits 1 when the agent did not confirm the stop", async t => {
  const message = "Stopped sharing 34 sessions.\nThe agent did not confirm.";
  for (const enforcement of ["committed-cleanup-unconfirmed", undefined]) {
    const r = await run(t, "off", ["--all"], { ok: true, verb: "off", all: true, enforcement, message });
    assert.deepEqual([r.code, r.out, r.err], [1, `${message}\n`, ""]);
  }
});

test("--all with a session, twice, or with an option the verb does not know calls nothing", async t => {
  const exclusive = "invalid-session: --all and a session are mutually exclusive";
  for (const [verb, args, error] of [
    ["on", ["n-1", "--all", "--confirm", "on"], exclusive],
    ["off", ["--all", "n-1"], exclusive],
    ["off", ["--all", ""], exclusive],
    ["on", ["--all", "--session", "n-1", "--confirm", "on"], exclusive],
    ["off", ["--session", "n-1", "--all"], exclusive],
    ["on", ["--all", "--all", "--confirm", "on"], 'invalid-session: unknown option "--all"'],
    ["off", ["--all", "--all"], 'invalid-session: unknown option "--all"'],
    ["off", ["--all", "--live-chat"], 'invalid-session: unknown option "--live-chat"'],
    ["on", ["--all=yes", "--confirm", "on"], 'invalid-session: unknown option "--all=yes"'],
    ["on", ["--confirm", "--all"], "invalid-session: missing value for --confirm"],
    ["off", ["--session", "--all"], "invalid-session: missing value for --session"],
    ["off", ["--root", "--all"], "invalid-session: missing value for --root"]
  ]) {
    const r = await run(t, verb, args, { ok: true, message: "must not be called" });
    assert.deepEqual(r.calls, [], args.join(" "));
    assert.deepEqual([r.code, r.out, r.err], [1, "", `h2a remote ${verb}: ${error}\n`]);
  }
});

test("one-by-one on and off keep their JSON and their request", async t => {
  for (const [verb, args, extra] of [
    ["on", ["n-1", "--confirm", "on"], { confirm: "on" }],
    ["off", ["n-1"], {}]
  ]) {
    const result = { ok: true, verb, state: "ok", sessionId: "n-1", message: "kept inside the JSON" };
    const r = await run(t, verb, args, result);
    assert.deepEqual(r.calls, [[verb, { ...r.base, ...extra, liveChat: false, session: "n-1" }]]);
    assert.deepEqual([r.code, r.out, r.err], [0, `${JSON.stringify(result, null, 2)}\n`, ""]);
  }
});

test("the parser inside runCli refuses --all and leaves every file as it was", async t => {
  // `on` checks the terminal before it parses: give it one, so --all is what is refused.
  for (const stream of [process.stdin, process.stdout]) {
    const old = Object.getOwnPropertyDescriptor(stream, "isTTY");
    t.after(() => (old ? Object.defineProperty(stream, "isTTY", old) : delete stream.isTTY));
    Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
  }
  const base = tempRoot(t);
  const env = { H2A_REMOTE_CONTROL: "1", HOME: base, XDG_CONFIG_HOME: join(base, "config") };
  const sid = nativeCatalogueSid("fixture");
  assert.ok(setShareOptIn({ configDir: join(base, "config", "sentropic", "h2a"), env, sid, hostGeneration: "g", incarnation: "i" }).ok);
  const files = () => readdirSync(base, { recursive: true }).sort().map(name => {
    const path = join(base, name);
    const stat = statSync(path);
    return [name, stat.mtimeMs, stat.isFile() ? readFileSync(path, "utf8") : null];
  });
  const before = files();
  for (const [verb, args] of [
    ["on", ["--all", "--confirm", "on"]],
    ["on", [sid, "--all", "--confirm", "on"]],
    ["off", ["--all"]],
    ["off", [sid, "--all"]]
  ]) {
    const io = capture();
    const code = await runCli(["remote", verb, ...args, "--root", join(base, "store")], io.streams, { env });
    assert.deepEqual([code, io.out(), io.err()], [1, "", `h2a remote ${verb}: invalid-session: unknown option "--all"\n`]);
    assert.deepEqual(files(), before);
  }
});

test("no remote MCP tool accepts all", () => {
  const remote = H2A_CLI_MCP_TOOL_DESCRIPTORS.filter(tool => tool.name.startsWith("h2a_remote_"));
  assert.ok(remote.some(tool => tool.name === "h2a_remote_off"));
  for (const tool of remote) {
    assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, "all"), false, tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }
});

test("the help and the skill document --all", () => {
  const io = capture();
  assert.equal(runCli(["--help"], io.streams, { env: { H2A_REMOTE_CONTROL: "1" } }), 0);
  assert.match(io.out(), /h2a remote on <session> --confirm on .*--all instead of <session>/);
  assert.match(io.out(), /h2a remote off <session> .*--all instead of <session>/);
  const skill = readFileSync(new URL("../skills/remote/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /h2a remote on --all --confirm on --live-chat/);
  assert.match(skill, /h2a remote off --all/);
  assert.match(skill, /never answer the prompt/i);
});
