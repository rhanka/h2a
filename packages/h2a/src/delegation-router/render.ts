/**
 * Exact launch rendering. Builds the `h2a_run` arguments object plus the
 * canonical local argv (`h2a run <profile> … --prompt-stdin`).
 *
 * Field order mirrors `buildH2aRunInvocation` (same package,
 * `runtime/mcp/agent-launch.ts`): `--no-h2a`/`--no-gw` before `--model`,
 * `--model` before `--effort`, `--effort` before `--headless`. The prompt
 * always travels on stdin, never in argv. Muse targets cannot launch
 * headless (no stdin prompt contract — verified in the h2a-run skill).
 */
import type { DelegationLaunch, DelegationProfile } from "./types.js";

/** Muse/vibe-style targets run attached; every other profile runs headless. */
export function headlessFor(profile: DelegationProfile): boolean {
  return profile !== "muse";
}

/** Quote one argv word when it leaves the safe literal set. */
export function quoteArg(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export interface RenderInput {
  readonly profile: DelegationProfile;
  readonly workspace: string;
  readonly name: string;
  readonly model: string;
  readonly effort: string;
  readonly prompt: string;
}

/**
 * Render the exact launch. `h2aSidecar` follows the model-eval convention:
 * omitted for headless runs, explicit `false` with an attached (muse) run.
 * The argv flag order is byte-identical to `buildH2aRunInvocation` for the
 * same request (`--prompt-stdin`, `--h2a`/`--no-h2a`, `--no-gw`, `--model`,
 * `--effort`, then `--headless`).
 */
export function renderLaunch(input: RenderInput): DelegationLaunch {
  const headless = headlessFor(input.profile);
  const args: DelegationLaunch["arguments"] = {
    profile: input.profile,
    name: input.name,
    workspace: input.workspace,
    model: input.model,
    effort: input.effort as DelegationLaunch["arguments"]["effort"],
    gateway: "off",
    background: true,
    headless,
    prompt: input.prompt,
    ...(headless ? {} : { h2aSidecar: false as const })
  };

  const parts = [
    "h2a",
    "run",
    input.profile,
    quoteArg(input.workspace),
    "--no-attach",
    "--background",
    "--json",
    "--name",
    quoteArg(input.name),
    "--prompt-stdin",
    args.h2aSidecar ? "--h2a" : "--no-h2a",
    "--no-gw",
    "--model",
    quoteArg(input.model),
    "--effort",
    input.effort
  ];
  if (headless) parts.push("--headless");
  return { tool: "h2a_run", arguments: args, argv: parts.join(" ") };
}

/**
 * Normalize a workspace for the receipt: absolute path required (same check
 * as the `h2a_run` validator). Relative or empty → null (caller refuses).
 */
export function normalizeWorkspace(workspace: string | undefined): string | null {
  if (workspace === undefined || workspace.length === 0) return null;
  if (!workspace.startsWith("/")) return null;
  return workspace;
}
