// A private PTY leader, a fictitious foreground executable and its stdio child.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { H2A_ROOT: root, SCENARIO: scenario, PROVIDER_HOST: host = "claude", PROVIDER_BIN: bin = "claude" } = process.env;
const cwd = process.cwd();
if (process.argv[2] === "launcher") {
  const { providerLaunch } = await import("@sentropic/h2a-runtime/provider-evidence");
  if (scenario === "child") process.env.CLAUDE_CODE_CHILD_SESSION = "fixture";
  const observe = providerLaunch(host, bin, [], cwd, "fixture-run", "human");
  delete process.env.CLAUDE_CODE_CHILD_SESSION;
  const leader = process.ppid;
  const terminal = scenario === "tmux" ? "%42" : { applicationFacet: "cli", foregroundProcessGroup: leader };
  const shell = observe(leader, terminal) ?? null;
  const child = spawn(bin, [], { stdio: ["inherit", "inherit", "inherit", "ipc"] });
  await once(child, "message");
  const shellFacet = observe(leader, { applicationFacet: "shell", foregroundProcessGroup: leader }) ?? null;
  const wrongCommand = providerLaunch(host, bin, ["--resume", "other"], cwd, "fixture-run", "human");
  const mismatch = wrongCommand(leader, terminal) ?? null;
  const launch = observe(leader, terminal) ?? null;
  writeFileSync("launch.json", JSON.stringify({ launch, shell, shellFacet, mismatch, leader, pid: child.pid }));
  child.send("open");
  process.exitCode = (await once(child, "exit"))[0] ?? 1;
} else if (process.argv[2] === "relay") {
  execFileSync(process.execPath, [process.env.HARNESS, "server"], { stdio: "inherit" });
} else {
  const { createMcpServer, listConductorClaims, listPresence } = await import("../../dist/index.js");
  const { durableWorkspaceId } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id");
  const { canonicalBytes } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire");
  const fixture = JSON.parse(readFileSync("launch.json", "utf8"));
  const instance = `${host}:fixture:aaaaaaaaaaaa`, sessionId = "sess:fixture";
  let attemptId = "generation-1";
  const server = createMcpServer({ root, workspaceRoot: cwd, focusEnv: { H2A_SESSION_CLASS: "human" },
    transport: scenario === "central" ? "central" : "stdio",
    // "no-identity": identity_disabled carries no attemptId at all.
    ...(scenario === "no-identity" ? {} : { identity: { status: () => ({ state: "identity_ready", signingAvailable: true, instance, sessionId, attemptId }) } }),
    sendContext: { instance, privateKeyPem: "fixture" } });
  let canonical = "ok", live;
  try {
    live = server.sessions.open({ instance, sessionId, host, pid: process.pid,
      workspace: { id: durableWorkspaceId(cwd), path: cwd, host, label: "fixture" } });
    canonicalBytes(live);
  } catch (error) { canonical = String(error?.code ?? error?.message ?? error); }
  const opened = listPresence(root, { sweep: false })[0];
  if (scenario === "rotated") attemptId = "generation-2";
  const claim = await server.callTool("h2a_conductor_claim", { instance, workspacePath: cwd });
  writeFileSync(join(cwd, "result.json"), JSON.stringify({ ...fixture, opened, canonical,
    liveEvidence: live?.providerEvidence ?? null, liveHasAttemptId: !!live?.providerEvidence && "attemptId" in live.providerEvidence, claim, server: process.pid,
    rows: listConductorClaims(root) }));
  server.sessions.closeAll();
}
