// `h2a run` publishes TWO presences for one session: the wrapper's `--wake
// native` reader and the agent's own MCP server. They must delegate as one,
// and nothing outside that launch may borrow the seat.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { captureLegacyClaimCutoff } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/index";
import { authorizeMcpVibeDelegation } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/vibe-delegation";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import * as presence from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { createLocalStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/store";
import { handleSessionOpenAsync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";
import { createMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server";
import { fixtureCommit, seedClaimHistory } from "./helpers/claim-history.js";
import { qualificationRoot, qualifiedEnvironment } from "./helpers/qual-env.js";

const TREE = fileURLToPath(new URL("./helpers/launched-tree.mjs", import.meta.url));
const TERMINAL = "h2a-cv-muse";
const REFUSED = /requires a live conductor or swarm/;
const options = { skip: process.platform !== "linux", concurrency: true };
const READER = "muse:cv-muse:aaaaaaaaaaaa";
const AGENT = "muse:cv:bbbbbbbbbbbb";
const OTHER = "muse:other:cccccccccccc";

async function launch(t, cli) {
  const scratch = join(process.cwd(), "tmp");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "vibe-launched-"));
  const [root, main, lane] = ["bus", "main", "lane"].map(leaf => join(dir, leaf));
  mkdirSync(main);
  mkdirSync(lane);
  createLocalStore({ root });
  const tree = { role: "wrapper", children: [{ role: "reader" }, { role: "outsider" }, cli] };
  const env = { ...process.env };
  delete env.TMUX_PANE;
  const child = spawn(process.execPath, [TREE, JSON.stringify(tree)],
    { stdio: ["pipe", "pipe", "inherit"], detached: true, env });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  });
  const expected = node => 1 + (node.children ?? []).reduce((sum, next) => sum + expected(next), 0);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const pids = {};
  for (let left = expected(tree); left > 0; left--) { const { role, pid } = await next(); pids[role] = pid; }

  const wsId = "ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa";
  const at = new Date().toISOString();
  const publish = (instance, role, { host = "muse", nativePty, path = main } = {}) => presence.writePresence(root, {
    sessionId: `sess:${instance}`, instance, host, pid: pids[role], startedAt: at, heartbeatAt: at, state: "live",
    workspace: { id: wsId, path, host, label: "fixture" },
    ...(nativePty ? { launchContext: { cwd: path, command: "fixture", nativePty } } : {}),
    interests: { scopes: ["scope:default"], negotiations: [] }, subscribedTopics: [],
  });
  return {
    root, main, lane, pids, publish,
    publishReader: (extra = {}) => publish(READER, "reader", { nativePty: { session: TERMINAL, cliPid: pids.cli }, ...extra }),
    seat(instance) {
      seedClaimHistory(root, { type: "claim", workspaceId: wsId, instance, at });
      captureLegacyClaimCutoff(root);
    },
    control: instance => createLocalStore({ root }).registerInstance({ id: instance, instance, roles: ["CONTROL"],
      scopes: ["scope:default"], capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: at }),
    async cliVerdict() {
      child.stdin.write(`${JSON.stringify({ root, lane, main })}\n`);
      return (await next()).verdict;
    },
    mcp: (instance, terminal = TERMINAL) => () => authorizeMcpVibeDelegation(root, lane, main,
      { delegatorInstance: instance, delegatorTmuxSession: terminal }),
    terminalOf(instance) {
      const live = presence.listPresence(root, { sweep: false });
      return presence.launchedTerminal(live, live.find(row => row.instance === instance));
    },
  };
}

const caller = { role: "caller", caller: true };
const muse = { role: "cli", children: [{ role: "mcp" }, caller] };

for (const holder of [READER, AGENT]) {
  test(`the seat held by ${holder} serves both presences of the launch`, options, async t => {
    const f = await launch(t, muse);
    f.publishReader();
    f.publish(AGENT, "mcp"); // Muse hides the launch environment from its MCP server.
    assert.match(await f.cliVerdict(), REFUSED, "no seat, no delegation");
    f.seat(holder);
    assert.equal(await f.cliVerdict(), "accepted");
    assert.equal(f.terminalOf(AGENT), TERMINAL);
    assert.doesNotThrow(f.mcp(AGENT));
    assert.doesNotThrow(f.mcp(READER));
    assert.throws(f.mcp(AGENT, "h2a-elsewhere"), REFUSED);
  });

  test(`two owned identities of one launch are not ambiguous (seat: ${holder})`, options, async t => {
    const f = await launch(t, muse);
    f.publishReader();
    f.publish(AGENT, "mcp", { nativePty: { session: TERMINAL, cliPid: f.pids.cli } });
    f.seat(holder);
    assert.equal(await f.cliVerdict(), "accepted");
    assert.doesNotThrow(f.mcp(AGENT));
  });
}

test("CONTROL held by the agent's MCP identity serves the launch", options, async t => {
  const f = await launch(t, muse);
  f.publishReader();
  f.publish(AGENT, "mcp");
  f.control(AGENT);
  assert.equal(await f.cliVerdict(), "accepted");
});

test("Vibe's MCP server is bound through its app server only", options, async t => {
  const f = await launch(t, { role: "cli", children: [caller,
    { role: "app", title: "vibe-app-server", children: [{ role: "mcp" }] },
    { role: "shell", children: [{ role: "nested" }] }] });
  f.publishReader({ host: "vibe" });
  f.publish(AGENT, "mcp", { host: "vibe" });
  f.publish(OTHER, "nested", { host: "vibe" });
  assert.equal(f.terminalOf(AGENT), TERMINAL);
  assert.equal(f.terminalOf(OTHER), undefined);
  f.seat(AGENT);
  assert.equal(await f.cliVerdict(), "accepted");
});

// Every unrelated session below holds the seat, or borrows it, in the same workspace.
const nested = { role: "cli", children: [caller, { role: "mcp" },
  { role: "innerCli", children: [{ role: "nested" }] }] };
for (const [label, tree, role, extra] of [
  ["an agent started from the CLI's shell", nested, "nested", {}],
  ["an agent that inherited the launch environment", nested, "nested", { inherits: true }],
  ["a process beside the CLI sharing only the terminal name", muse, "outsider", { terminal: true }],
  ["another host attached under the CLI", muse, "mcp", { host: "claude" }],
]) {
  test(`${label} is not the launched session`, options, async t => {
    const f = await launch(t, tree);
    f.publishReader();
    if (role !== "mcp") f.publish(AGENT, "mcp");
    f.publish(OTHER, role, { host: extra.host,
      ...(extra.terminal ? { nativePty: { session: TERMINAL } } : {}),
      ...(extra.inherits ? { nativePty: { session: TERMINAL, cliPid: f.pids.cli } } : {}) });
    f.seat(OTHER);
    assert.match(await f.cliVerdict(), REFUSED);
    assert.throws(f.mcp(READER), REFUSED);
  });

  test(`${label} cannot borrow the launched session's seat`, options, async t => {
    const f = await launch(t, tree);
    f.publishReader();
    f.publish(OTHER, role, { host: extra.host,
      ...(extra.terminal ? { nativePty: { session: TERMINAL } } : {}),
      ...(extra.inherits ? { nativePty: { session: TERMINAL, cliPid: f.pids.cli } } : {}) });
    f.seat(READER);
    assert.throws(f.mcp(OTHER), REFUSED);
  });
}

// Rows above are written directly; here the agent of a plain tmux terminal goes
// through its own server's tool and names the launched MCP server's process.
for (const [path, reopen] of [
  ["stdio", (server, args) => server.callTool("h2a_session_open", args)],
  ["central", (server, args) => handleSessionOpenAsync(server.sessions, args, { instance: OTHER })],
]) {
  test(`a session re-opened with the launched MCP's pid cannot borrow the seat (${path})`, options, async t => {
    const f = await launch(t, muse);
    f.publishReader();
    f.publish(AGENT, "mcp");
    f.seat(READER);
    const { workspace } = presence.listPresence(f.root, { sweep: false }).find(row => row.instance === READER);
    const processOf = role => ({ pid: f.pids[role], startTime: observeProcess(f.pids[role]).startTime });
    const [own, launched] = [processOf("outsider"), processOf("mcp")];
    const server = createMcpServer({ root: f.root, sessions: { autoHeartbeat: false, defaultPid: own.pid }, identity: {
      status: () => ({ state: "identity_ready", attemptId: "fixture", instance: OTHER, sessionId: "sess:fixture", signingAvailable: true }),
      start: () => {}, retry: () => false, cancel: () => {}, signer: () => undefined,
    } });
    const { sessionId } = server.sessions.open({ instance: OTHER, host: "muse", workspace, ...own,
      launchContext: { cwd: f.main, command: "fixture", tmux: { session: "plain", pane: "%1" } } });
    assert.throws(f.mcp(OTHER, "plain"), REFUSED, "no seat of its own");

    const opened = await reopen(server, { instance: OTHER, host: "muse", sessionId, ...launched });
    assert.equal(opened.error, undefined);
    const row = presence.readPresence(f.root, sessionId);
    assert.deepEqual({ pid: row.pid, startTime: row.startTime }, own, "the observed process is kept");
    assert.throws(f.mcp(OTHER, "plain"), REFUSED);

    // Control: that pid alone is what would have opened the seat.
    presence.writePresence(f.root, { ...row, ...launched });
    assert.doesNotThrow(f.mcp(OTHER, "plain"));
  });
}

test("a presence in another workspace is not bound to the launch", options, async t => {
  const f = await launch(t, muse);
  f.publishReader();
  f.publish(AGENT, "mcp", { path: f.lane });
  f.seat(AGENT);
  assert.throws(f.mcp(READER), REFUSED);
  assert.equal(f.terminalOf(AGENT), undefined);
});

test("a real MCP server without launch environment delegates with its reader's seat", options, async t => {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(qualificationRoot, "vibe-launched-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [root, checkout, bin] = [join(dir, "bus", ".h2a"), join(dir, "project"), join(dir, "bin")];
  const lane = join(checkout, ".tmp", "builder");
  for (const path of [root, checkout, bin]) mkdirSync(path, { recursive: true });
  const env = qualifiedEnvironment(dir);
  const git = (...args) => execFileSync("git", args, { cwd: checkout, env, stdio: "pipe" });
  git("init", "-q");
  fixtureCommit(checkout);
  git("worktree", "add", "-qb", "builder", lane);
  writeFileSync(join(bin, "vibe"), "#!/bin/sh\necho DONE\n", { mode: 0o700 });
  writeFileSync(join(dir, "vibe.env"), "MISTRAL_API_KEY=fictitious-delegated-key\n", { mode: 0o600 });
  const driver = fileURLToPath(new URL("./helpers/launched-mcp-driver.mjs", import.meta.url));
  // Same shape as the launch wrapper: one shell forks the reader, then the CLI.
  const { stdout } = await promisify(execFile)("bash", ["-c",
    'sleep 60 >/dev/null 2>&1 & reader=$!; "$0" "$1" "$reader" "${@:2}"; code=$?; kill $reader; exit $code',
    process.execPath, driver, dir, root, checkout, lane], { timeout: 60_000 });
  const { terminal, alone, unseated, seated } = JSON.parse(stdout);
  assert.equal(terminal, null, "the MCP presence carries no terminal of its own");
  assert.match(alone.error, /conductor or swarm/);
  assert.match(unseated.error, REFUSED);
  assert.equal(seated.state, "done", JSON.stringify(seated));
});
