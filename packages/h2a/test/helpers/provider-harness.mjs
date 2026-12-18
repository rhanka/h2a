// A private PTY leader, a fictitious foreground executable and its stdio child.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { H2A_ROOT: root, SCENARIO: scenario } = process.env;
const cwd = process.cwd();
if (process.argv[2] === "launcher") {
  const { providerLaunch } = await import("../../../h2a-runtime/dist/provider-evidence.js")
    .catch(error => { if (error.code !== "ERR_MODULE_NOT_FOUND") throw error; return {}; });
  if (scenario === "child") process.env.CLAUDE_CODE_CHILD_SESSION = "fixture";
  const observe = providerLaunch?.("claude", "claude", [], cwd, "fixture-run", "human");
  delete process.env.CLAUDE_CODE_CHILD_SESSION;
  const leader = process.pid;
  const terminal = scenario === "tmux" ? "%42" : { applicationFacet: "cli", foregroundProcessGroup: leader };
  const shell = observe?.(leader, terminal) ?? null;
  const child = spawn("claude", [], { stdio: ["inherit", "inherit", "inherit", "ipc"] });
  await once(child, "message");
  const launch = observe?.(leader, terminal) ?? null;
  writeFileSync("launch.json", JSON.stringify({ launch, shell, leader, pid: child.pid }));
  child.send("open");
  process.exitCode = (await once(child, "exit"))[0] ?? 1;
} else if (process.argv[2] === "relay") {
  execFileSync(process.execPath, [process.env.HARNESS, "server"], { stdio: "inherit" });
} else {
  const { createMcpServer, listConductorClaims, listPresence } = await import("../../dist/index.js");
  const { durableWorkspaceId } = await import("../../dist/runtime/identity/workspace-id.js");
  const fixture = JSON.parse(readFileSync("launch.json", "utf8"));
  const instance = "claude:fixture:aaaaaaaaaaaa", sessionId = "sess:fixture";
  const server = createMcpServer({ root, workspaceRoot: cwd, focusEnv: { H2A_SESSION_CLASS: "human" },
    transport: scenario === "central" ? "central" : "stdio",
    identity: { status: () => ({ state: "identity_ready", signingAvailable: true, instance, sessionId, attemptId: "generation-1" }) },
    sendContext: { instance, privateKeyPem: "fixture" } });
  server.sessions.open({ instance, sessionId, host: "claude", pid: process.pid,
    workspace: { id: durableWorkspaceId(cwd), path: cwd, host: "claude", label: "fixture" } });
  const opened = listPresence(root, { sweep: false })[0];
  const claim = await server.callTool("h2a_conductor_claim", { instance, workspacePath: cwd });
  writeFileSync(join(cwd, "result.json"), JSON.stringify({ ...fixture, opened, claim, server: process.pid,
    rows: listConductorClaims(root) }));
  server.sessions.closeAll();
}
