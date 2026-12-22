import { normalizeAgyEffort, resolveAgyModel, resolveLaunchModelAlias } from "./agy-claude.js";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { assertManualLaunch, D2_MANUAL_ARGS } from "./d2-manual-permissions.js";

export const AGENT_LAUNCH_PROFILES = ["claude", "codex", "agy", "muse", "vibe"] as const;
export type AgentLaunchProfile = (typeof AGENT_LAUNCH_PROFILES)[number];

export const AGENT_LAUNCH_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type AgentLaunchEffort = (typeof AGENT_LAUNCH_EFFORTS)[number] | "max";

export function isAgentLaunchProfile(value: string): value is AgentLaunchProfile {
  return (AGENT_LAUNCH_PROFILES as readonly string[]).includes(value);
}

export function isAgentLaunchEffort(value: string, profile?: string): value is AgentLaunchEffort {
  return (AGENT_LAUNCH_EFFORTS as readonly string[]).includes(value)
    || (value === "max" && (profile === "claude" || profile === "codex" || profile === "muse"));
}

export type AgentLaunchArgsOptions = {
  profile: AgentLaunchProfile;
  prompt?: string;
  agent?: string;
  model?: string;
  effort?: AgentLaunchEffort;
  resumeId?: string;
  headless?: boolean;
  bare?: boolean;
  gatewayProxied?: boolean;
  cwd?: string;
  /** Codex only: absolute git common dir added to the sandbox writable roots (#816). */
  gitCommonDir?: string;
};

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const AGENT_LAUNCH_PROMPT_MAX_BYTES = 65_536;

export function assertAgentLaunchModel(model: string): void {
  if (!MODEL_RE.test(model)) {
    throw new Error(
      "invalid model (use 1-128 letters, digits, '.', '_', ':', '/', or '-', without a leading '-')",
    );
  }
}

function assertAgentLaunchAgent(agent: string): void {
  if (!MODEL_RE.test(agent)) {
    throw new Error(
      "invalid agent (use 1-128 letters, digits, '.', '_', ':', '/', or '-', without a leading '-')",
    );
  }
}

export function assertAgentLaunchPrompt(prompt: string): void {
  if (prompt.trim().length === 0) {
    throw new Error("agent launch prompt must not be empty");
  }
  if (prompt.includes("\0")) {
    throw new Error("agent launch prompt must not contain NUL");
  }
  if (Buffer.byteLength(prompt, "utf8") > AGENT_LAUNCH_PROMPT_MAX_BYTES) {
    throw new Error(
      `agent launch prompt exceeds ${AGENT_LAUNCH_PROMPT_MAX_BYTES} UTF-8 bytes`,
    );
  }
}

/**
 * Encode the managed prompt for the selected CLI's stdin contract. AGY's
 * text-mode --print flag requires the prompt in argv, so headless AGY uses
 * its stream-json input mode to preserve the no-prompt-in-argv guarantee.
 */
export function buildAgentLaunchStdin(
  options: Pick<AgentLaunchArgsOptions, "profile" | "prompt" | "headless">,
): string | undefined {
  if (options.prompt === undefined) return undefined;
  assertAgentLaunchPrompt(options.prompt);
  if (options.profile === "agy" && options.headless) {
    return `${JSON.stringify({
      event: "user",
      message: { content: options.prompt },
    })}\n`;
  }
  return options.prompt;
}

/**
 * Build argv for a managed Claude/Codex/AGY/Muse session. `prompt` is validated here but
 * is deliberately NEVER serialized into argv: interactive launches paste it
 * through tmux stdin, while headless launches feed it to the CLI's native
 * stdin contract.
 */
export function buildAgentLaunchArgs(options: AgentLaunchArgsOptions): string[] {
  if (options.prompt !== undefined) assertAgentLaunchPrompt(options.prompt);
  if (options.agent !== undefined) assertAgentLaunchAgent(options.agent);
  if (options.model !== undefined) assertAgentLaunchModel(options.model);
  if (options.agent !== undefined && options.profile !== "agy") {
    throw new Error("agent selection is supported only for the AGY profile");
  }
  if (options.headless && !options.prompt) {
    throw new Error("headless agent launch requires a prompt");
  }
  if (options.headless && options.resumeId) {
    throw new Error("headless agent launch cannot resume a conversation");
  }

  if (options.profile === "claude") {
    const model = resolveLaunchModelAlias(options.model);
    const args = [
      ...(options.bare ? ["--bare"] : []),
      ...(model ? ["--model", model] : []),
      ...(options.effort ? ["--effort", options.effort] : []),
      ...(options.headless ? ["-p", "--input-format", "text"] : []),
      ...(options.resumeId ? ["--resume", options.resumeId] : []),
      ...(options.gatewayProxied ? D2_MANUAL_ARGS : []),
    ];
    if (options.gatewayProxied) assertManualLaunch(args, options.cwd);
    return args;
  }

  if (options.profile === "agy") {
    const effort = normalizeAgyEffort(options.effort, options.model);
    const model = resolveAgyModel(options.model, options.effort ?? effort);
    return [
      ...(options.agent ? ["--agent", options.agent] : []),
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
      ...(options.headless
        ? [
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
          ]
        : []),
      ...(options.resumeId ? ["--conversation", options.resumeId] : []),
    ];
  }

  if (options.profile === "vibe") {
    if (options.headless) {
      // Headless Vibe is owned by the worktree-and-delegation supervisor.
      throw new Error("headless Vibe requires the dedicated build supervisor");
    }
    return [
      // Model/effort are config/env concerns on vibe (VIBE_ACTIVE_MODEL,
      // thinking level), not launch argv flags.
      ...(options.resumeId ? ["--resume", options.resumeId] : []),
    ];
  }

  if (options.profile === "muse") {
    if (options.headless) {
      // Sanctioned headless contract (Track 01M8NF9RM39GEKM4VRD7YK1Z):
      // `muse exec --prompt-file <PATH> --json` has no stdin prompt contract
      // (verified: piped stdin reports "missing prompt"), so the prompt rides
      // a private 0600 file in the run state dir (never /tmp, never argv).
      // The file path is injected later by headlessCommand as
      // `--prompt-file <runDir>/result.json.prompt`; this argv carries only
      // the non-prompt options. The supervisor owns isolation selection.
      // `exec` LEADS: Muse parses any option before it as a top-level TUI
      // option and rejects `--json` there (Muse 1.4.25, exit 2).
      return [
        "exec",
        ...(options.model ? ["--model", options.model] : []),
        ...(options.effort ? ["--reasoning-effort", options.effort] : []),
        "--json",
        "--approval-mode",
        "never",
      ];
    }
    return [
      ...(options.model ? ["--model", options.model] : []),
      ...(options.effort ? ["--reasoning-effort", options.effort] : []),
      // `muse resume` is a subcommand and must lead the argv (like codex);
      // root flags may appear on either side of it.
      ...(options.resumeId ? ["resume", options.resumeId] : []),
    ];
  }

  return [
    ...(options.model ? ["-m", options.model] : []),
    ...(options.effort
      ? ["-c", `model_reasoning_effort=${JSON.stringify(options.effort)}`]
      : []),
    ...(options.gitCommonDir
      ? ["-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([options.gitCommonDir])}`]
      : []),
    ...(options.headless
      ? ["exec", "-"]
      : options.resumeId
        ? ["resume", options.resumeId]
        : []),
  ];
}

/** Resolve the sandbox root only when Git agrees with the lane's checkout registration. */
export function resolveCodexGitCommonDir(cwd: string, home: string): string | undefined {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  try {
    const workCwd = realpathSync(cwd);
    const homeDir = realpathSync(home);
    const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], {
      cwd: workCwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    if (git.status !== 0) return undefined;
    const paths = git.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    if (paths.length !== 3 || !paths.every(isAbsolute)) return undefined;
    const [top, gitDir, candidate] = paths.map(path => realpathSync(path)) as [string, string, string];
    if (workCwd !== top && !workCwd.startsWith(`${top}${sep}`)) return undefined;

    const marker = join(top, ".git");
    const markerType = lstatSync(marker);
    let allowed: string;
    if (markerType.isDirectory()) {
      allowed = realpathSync(marker);
      if (gitDir !== allowed) return undefined;
    } else {
      // A linked checkout must have a reciprocal entry in <repo>/.git/worktrees.
      // Derive its authorized root from that entry independently of `commondir`.
      const worktrees = dirname(gitDir);
      const repoGitDir = dirname(worktrees);
      if (!markerType.isFile() || basename(worktrees) !== "worktrees" || basename(repoGitDir) !== ".git") return undefined;
      const backlink = readFileSync(join(gitDir, "gitdir"), "utf8").replace(/\r?\n$/, "");
      if (!backlink || realpathSync(resolve(gitDir, backlink)) !== marker) return undefined;
      allowed = realpathSync(repoGitDir);
    }

    if (candidate !== allowed || candidate === parse(candidate).root || candidate === homeDir || homeDir.startsWith(`${candidate}${sep}`)) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}
