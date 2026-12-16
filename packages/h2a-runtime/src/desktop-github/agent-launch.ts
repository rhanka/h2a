/** Agent-only gh/git launcher (V02). Dark: installs nothing, edits no PATH or ghPath. */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGhEnv, buildGitEnv, readLauncherConfig, type AgentEnv } from "./agent-env.js";
export type { AgentEnv };
export const AGENT_COMMAND_UNSUPPORTED = 64, AGENT_LAUNCHER_INVALID = 78;
export type LauncherDeps = { readonly check: () => number;
  readonly spawn: (c: string, a: string[], e: AgentEnv) => number };
const GIT_FLAG_GLOBALS = new Set(["-v", "--version", "-h", "--help", "-p", "--paginate", "-P", "--no-pager",
  "--no-replace-objects", "--no-lazy-fetch", "--no-optional-locks", "--no-advice", "--bare", "--html-path",
  "--man-path", "--info-path", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]);
const GIT_VALUE_GLOBALS = new Set(["--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source"]);
function hasRefusedGitGlobal(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || arg === "--") break;
    if (arg === "-c" || (arg.startsWith("-c") && arg.length > 2)) return true;
    if (arg === "--config-env" || arg.startsWith("--config-env=")) return true;
    if (arg.startsWith("--exec-path")) return true;
    if (arg === "-C") { if (++i >= args.length) return true; continue; }
    if (arg.startsWith("-C") && arg.length > 2) continue;
    const name = arg.split("=")[0]!;
    if (GIT_VALUE_GLOBALS.has(name)) { if (!arg.includes("=") && ++i >= args.length) return true; continue; }
    if (arg.includes("=") || !GIT_FLAG_GLOBALS.has(arg)) return true;
  }
  return false; }
const AUTH_FLAG = "--active|-h|--help|--(hostname|user)=\\S+|--(hostname|user) [^\\s-][^\\s]*";
const isSafeAuthStatus = (args: readonly string[]): boolean =>
  args.length === 2 || new RegExp(`^(${AUTH_FLAG})( (${AUTH_FLAG}))*$`).test(args.slice(2).join(" "));
// Built-in top-level gh commands only: "alias" is deliberately absent, so
// alias definitions and alias or extension invocations are refused with 64.
const GH_BUILTINS = new Set(["auth", "browse", "codespace", "gist", "issue", "org", "pr", "project", "release",
  "repo", "cache", "run", "workflow", "api", "attestation", "completion", "config", "extension", "ext", "gpg-key",
  "label", "ruleset", "search", "secret", "ssh-key", "status", "variable", "help"]);
function isRefusedGh(a: readonly string[]): boolean {
  if (a[0] === undefined || a[0] === "--help" || a[0] === "-h" || a[0] === "--version") return false;
  if (!GH_BUILTINS.has(a[0]!)) return true;
  if (a[0] === "auth") return a[1] !== "status" || !isSafeAuthStatus(a);
  return (a[0] === "extension" || a[0] === "ext") && a[1] === "install"; }
export function runLauncher(argv: readonly string[], env: AgentEnv, deps: LauncherDeps): number {
  const [target, ...args] = argv, config = readLauncherConfig(env);
  if (!config) return AGENT_LAUNCHER_INVALID;
  if (target === "git") return hasRefusedGitGlobal(args) ? AGENT_COMMAND_UNSUPPORTED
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
