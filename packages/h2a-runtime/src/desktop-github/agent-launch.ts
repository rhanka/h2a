/**
 * Agent-only `gh`/`git` launcher (CM-VAULT-01 V02). DARK by construction (§6): it installs
 * nothing and edits no PATH, agent environment or gateway-host `ghPath` — the owner does.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGhEnv, buildGitEnv, readLauncherConfig, type AgentEnv } from "./agent-env.js";
export type { AgentEnv };
export const AGENT_COMMAND_UNSUPPORTED = 64;
export const AGENT_LAUNCHER_INVALID = 78;
export type LauncherDeps = {
  readonly check: () => number;
  readonly spawn: (command: string, args: string[], env: AgentEnv) => number;
};
/** No interactive login, identity switch, token export or extension install (§4). */
function isRefusedGh(args: readonly string[]): boolean {
  const [command, subcommand] = args;
  if (command === "auth") return subcommand !== "status";
  return (command === "extension" || command === "ext") && subcommand === "install";
}
export function runLauncher(argv: readonly string[], env: AgentEnv, deps: LauncherDeps): number {
  const [target, ...args] = argv;
  const config = readLauncherConfig(env);
  if (!config) return AGENT_LAUNCHER_INVALID;
  if (target === "git") return deps.spawn(config.realGit, args, buildGitEnv(env));
  if (target !== "gh" || isRefusedGh(args)) return AGENT_COMMAND_UNSUPPORTED;
  const refusal = deps.check();
  if (refusal !== 0) return refusal === 75 ? refusal : AGENT_LAUNCHER_INVALID;
  return deps.spawn(config.realGh, args, buildGhEnv(env));
}
function runNative(command: string, args: string[], env: AgentEnv, stdio: "ignore" | "inherit"): number {
  const result = spawnSync(command, args, { env, stdio, shell: false });
  return result.error ? AGENT_LAUNCHER_INVALID : result.status ?? 1;
}
/** The compiled V01 entry point: a process contract (exit status), never a code dependency. */
const CHECK_CLI = fileURLToPath(new URL("./check-cli.js", import.meta.url));
export const defaultDeps: LauncherDeps = {
  check: () => runNative(process.execPath, [CHECK_CLI], { ...process.env }, "ignore"),
  spawn: (command, args, env) => runNative(command, args, env, "inherit"),
};
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runLauncher(process.argv.slice(2), { ...process.env }, defaultDeps);
}
