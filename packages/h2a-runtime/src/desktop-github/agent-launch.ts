/** Agent-only gh/git launcher (V02). Dark: installs nothing, edits no PATH or ghPath. */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGhEnv, buildGitEnv, readLauncherConfig, type AgentEnv } from "./agent-env.js";
export type { AgentEnv };
export const AGENT_COMMAND_UNSUPPORTED = 64, AGENT_LAUNCHER_INVALID = 78;
export type LauncherDeps = { readonly check: () => number;
  readonly spawn: (c: string, a: string[], e: AgentEnv) => number };
const isCredentialPair = (pair: string): boolean => /^credential(\..*)?\.helper$/i.test(pair.split("=")[0]!);
function hasGitOverride(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) { const arg = args[i]!;
    if (!arg.startsWith("-") || arg === "--") break;
    if (["-C", "--git-dir", "--exec-path", "--namespace", "--super-prefix"].includes(arg)) { i++; continue; }
    if ((arg === "-c" || arg === "--config-env") && isCredentialPair(args[++i] ?? "")) return true;
    if (arg.startsWith("-c") && arg.length > 2 && isCredentialPair(arg.slice(2))) return true;
    if (arg.startsWith("--config-env=") && isCredentialPair(arg.slice(13))) return true;
  }
  return false; }
const AUTH_FLAG = "--active|-h|--help|--(hostname|user)=\\S+|--(hostname|user) [^\\s-][^\\s]*";
const isSafeAuthStatus = (args: readonly string[]): boolean =>
  args.length === 2 || new RegExp(`^(${AUTH_FLAG})( (${AUTH_FLAG}))*$`).test(args.slice(2).join(" "));
const isRefusedGh = (a: readonly string[]): boolean => a[0] === "auth" ? a[1] !== "status" || !isSafeAuthStatus(a)
  : (a[0] === "extension" || a[0] === "ext") && a[1] === "install";
export function runLauncher(argv: readonly string[], env: AgentEnv, deps: LauncherDeps): number {
  const [target, ...args] = argv, config = readLauncherConfig(env);
  if (!config) return AGENT_LAUNCHER_INVALID;
  if (target === "git") return hasGitOverride(args) ? AGENT_COMMAND_UNSUPPORTED
    : deps.spawn(config.realGit, args, buildGitEnv(env));
  if (target !== "gh" || isRefusedGh(args)) return AGENT_COMMAND_UNSUPPORTED;
  const refusal = deps.check();
  if (refusal !== 0) return refusal === 75 ? refusal : AGENT_LAUNCHER_INVALID;
  return deps.spawn(config.realGh, args, buildGhEnv(env)); }
const CHECK_CLI = fileURLToPath(new URL("./check-cli.js", import.meta.url));
export const defaultDeps: LauncherDeps = {
  check: () => spawnSync(process.execPath, [CHECK_CLI], { env: { ...process.env }, stdio: "ignore",
    shell: false }).status ?? AGENT_LAUNCHER_INVALID,
  spawn: (command, args, env) => spawnSync(command, args, { env, stdio: "inherit", shell: false })
    .status ?? AGENT_LAUNCHER_INVALID,
};
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = runLauncher(process.argv.slice(2), { ...process.env }, defaultDeps);
