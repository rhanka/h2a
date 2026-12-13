import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  findEnclosingGitRoot, isPathUnderPrefix, OnboardingLaunchError, readAgyTrustPolicySync, safeRealpath,
} from "./onboarding-core.js";
import { dedicatedRunWorktree } from "./vibe-headless.js";

interface AgyRunTrustRequest {
  readonly runId: string;
  readonly actor: string;
  readonly scopeRoot: string;
  readonly path: string;
}

export interface AgyWorktreeCreation extends AgyRunTrustRequest {
  readonly repo: string;
  readonly gitCommonDir: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly expiresAtMs: number;
  readonly state: "available" | "revoked" | "consumed";
}

interface AgyRunTrustDeps {
  readonly enabled?: boolean;
  readonly readCreation: (runId: string) => AgyWorktreeCreation | undefined;
  readonly now?: () => number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function exactPath(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path &&
    !/[*?\[\]{}\\\x00-\x1f\x7f]/.test(path) && safeRealpath(path) === path;
}

function refuse(message: string): never {
  throw new OnboardingLaunchError({
    code: "cli-workspace-not-trusted", phase: "onboarding", message, retrySafe: true,
  });
}

export function inspectAgyWorktree(path: string, scopeRoot: string): { repo: string; gitCommonDir: string; dev: bigint; ino: bigint } | undefined {
  try {
    if (!exactPath(path) || !exactPath(scopeRoot) || path === scopeRoot || !isPathUnderPrefix(path, scopeRoot)) return undefined;
    const { lane, main } = dedicatedRunWorktree(path);
    const enclosingRepo = findEnclosingGitRoot(dirname(lane));
    if (lane !== path || isPathUnderPrefix(lane, main) ||
        (enclosingRepo && isPathUnderPrefix(enclosingRepo, scopeRoot))) return undefined;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const [top, common, gitDir, ...extra] = execFileSync("git", [
      "-C", lane, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir",
    ], { env, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).replace(/\n$/, "").split("\n");
    if (top !== lane || !common || !gitDir || extra.length) return undefined;
    const gitCommonDir = realpathSync(common), metadata = realpathSync(gitDir);
    const backlink = readFileSync(join(metadata, "gitdir"), "utf8").replace(/\n$/, "");
    if (dirname(metadata) !== join(gitCommonDir, "worktrees") || resolve(metadata, backlink) !== join(lane, ".git")) {
      return undefined;
    }
    const info = lstatSync(lane, { bigint: true });
    return info.isDirectory() && exactPath(lane) ? { repo: main, gitCommonDir, dev: info.dev, ino: info.ino } : undefined;
  } catch {
    return undefined;
  }
}

/** Prepare an in-memory candidate from supervisor-owned state. The caller must supply the internal switch. */
export function prepareAgyRunTrustSync(request: AgyRunTrustRequest, deps: AgyRunTrustDeps) {
  if (deps.enabled !== true) {
    throw new OnboardingLaunchError({
      code: "agy-run-trust-disabled", phase: "onboarding", message: "AGY run trust preparation is disabled",
      retrySafe: false,
    });
  }

  const { runId, actor, scopeRoot, path } = request;
  if (!runId || !actor || !exactPath(path)) refuse("AGY run trust requires an exact canonical path and run identity");
  const record = deps.readCreation(runId);
  if (!record || record.state !== "available" || record.runId !== runId || record.actor !== actor ||
      record.path !== path || record.scopeRoot !== scopeRoot) {
    refuse("AGY run trust requires a matching available worktree creation record");
  }

  let policy: ReturnType<typeof readAgyTrustPolicySync>;
  try {
    policy = readAgyTrustPolicySync(path, deps.env ?? process.env, true);
  } catch (error) {
    if (error instanceof OnboardingLaunchError) throw error;
    throw new OnboardingLaunchError({
      code: "cli-trust-audit-mismatch", phase: "onboarding", message: "Invalid AGY trust audit record", retrySafe: true,
    });
  }
  const wt = inspectAgyWorktree(path, scopeRoot);
  if (!wt || wt.repo !== record.repo || wt.gitCommonDir !== record.gitCommonDir || wt.dev !== record.dev || wt.ino !== record.ino) {
    refuse("AGY run trust requires the recorded linked worktree within the startup scope");
  }
  const now = (deps.now ?? Date.now)();
  if (!Number.isFinite(now) || !Number.isSafeInteger(record.expiresAtMs) || record.expiresAtMs <= now) {
    refuse("AGY worktree creation record has expired or has an invalid expiry");
  }

  const settingsJson = JSON.stringify({ trustedWorkspaces: [path] });
  return {
    settingsJson,
    audit: {
      runId, actor, scopeRoot, path, scope: "exact", settingsWritten: false,
      repo: record.repo, gitCommonDir: record.gitCommonDir, dev: record.dev.toString(), ino: record.ino.toString(),
      expiresAtMs: record.expiresAtMs, settingsHash: createHash("sha256").update(settingsJson).digest("hex"),
    },
    alerts: policy.alerts,
  } as const;
}
