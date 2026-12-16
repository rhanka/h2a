import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGY_CAGE_BACKEND,
  evaluateAgyCagePolicy,
  resolveAgyCageModel,
  type AgyCagePolicyDeps,
  type AgyCagePolicyRequest,
  type AgyCageWorktreeFacts,
} from "./agy-cage-policy.js";

const REPO_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."));
const FIXTURE_BASE = join(
  process.env.H2A_TEST_STATE_ROOT?.trim() || join(REPO_ROOT, "tmp"),
  "agy-cage-policy-test",
);
const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  mkdirSync(FIXTURE_BASE, { recursive: true, mode: 0o700 });
  chmodSync(FIXTURE_BASE, 0o700);
  const dir = mkdtempSync(join(FIXTURE_BASE, prefix));
  tempRoots.push(dir);
  return realpathSync(dir);
}

function makeFixturePaths() {
  const root = makeTempDir("agy-cage-policy-");
  const repoRoot = join(root, "repo");
  const worktree = join(repoRoot, "tmp", "worktrees", "lane-1");
  mkdirSync(worktree, { recursive: true });
  return { root, repoRoot, worktree };
}

function validRequest(worktree: string, overrides: Partial<AgyCagePolicyRequest> = {}): AgyCagePolicyRequest {
  return {
    profile: "agy",
    activity: "BUILD",
    headless: true,
    model: "gemini-4-hydrogen-high",
    laneName: "lane-1",
    brief: "Implement lot C1 policy checks.",
    conductor: "h-cond",
    worktree,
    ...overrides,
  };
}

function validDeps(repoRoot: string, worktree: string, overrides: Partial<AgyCagePolicyDeps> = {}): AgyCagePolicyDeps {
  const facts: AgyCageWorktreeFacts = {
    worktree,
    repoRoot,
    gitCommonDir: join(repoRoot, ".git"),
    conductorCommonDir: join(repoRoot, ".git"),
    isMainCheckout: false,
    isLinkedWorktree: true,
  };
  return {
    platform: "linux",
    operatorConfig: {
      agyBuildBackend: AGY_CAGE_BACKEND,
      conductorRoots: { "h-cond": repoRoot },
      registeredWorktrees: [worktree],
    },
    inspectWorktree: () => facts,
    ...overrides,
  };
}

function initGitRepoWithWorktree() {
  const root = makeTempDir("agy-cage-git-");
  const repoRoot = join(root, "repo");
  mkdirSync(repoRoot, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe", encoding: "utf8" });
  git(repoRoot, "init", "-b", "main");
  git(repoRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "init");
  const worktree = join(repoRoot, "tmp", "worktrees", "lane-a");
  mkdirSync(join(repoRoot, "tmp", "worktrees"), { recursive: true });
  git(repoRoot, "worktree", "add", "-b", "feat/lane-a", worktree);
  return { root, repoRoot: realpathSync(repoRoot), worktree: realpathSync(worktree), git };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AGY-CAGE-01 C1 policy", () => {
  it("disabled-by-default: refuses unless trusted host config enables agyBuildBackend=agy-cage-v1", () => {
    const { root, repoRoot, worktree } = makeFixturePaths();
    const xdgMissing = join(root, "xdg-missing");
    mkdirSync(xdgMissing, { recursive: true });
    const req = validRequest(worktree);

    expect(evaluateAgyCagePolicy(req, validDeps(repoRoot, worktree, {
      operatorConfig: undefined,
      env: { XDG_CONFIG_HOME: xdgMissing },
      laneWritableRoots: [worktree],
    }))).toEqual({
      allowed: false,
      code: "agy-cage-disabled",
      reason: expect.any(String),
    });

    for (const cfg of [{}, { agyBuildBackend: "off" }, { agyBuildBackend: "agy-cage-v2" }, { agyBuildBackend: true }]) {
      expect(evaluateAgyCagePolicy(req, validDeps(repoRoot, worktree, { operatorConfig: cfg }))).toMatchObject({
        allowed: false,
        code: "agy-cage-disabled",
      });
    }

    // Request-level override must be refused even when host config enables the backend.
    const forgedReq = { ...req, agyBuildBackend: AGY_CAGE_BACKEND } as unknown as AgyCagePolicyRequest;
    expect(evaluateAgyCagePolicy(forgedReq, validDeps(repoRoot, worktree))).toMatchObject({
      allowed: false,
      code: "agy-cage-disabled",
    });

    // Untrusted (group-writable) config file on disk must fail closed.
    const xdgBad = join(root, "xdg-bad");
    const cfgDir = join(xdgBad, "sentropic", "h2a");
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const cfgFile = join(cfgDir, "config.json");
    writeFileSync(cfgFile, JSON.stringify({
      agyBuildBackend: AGY_CAGE_BACKEND,
      conductorRoots: { "h-cond": repoRoot },
      registeredWorktrees: [worktree],
    }), { mode: 0o600 });
    chmodSync(cfgFile, 0o620);
    expect(evaluateAgyCagePolicy(req, validDeps(repoRoot, worktree, {
      operatorConfig: undefined,
      env: { XDG_CONFIG_HOME: xdgBad },
      laneWritableRoots: [worktree],
    }))).toMatchObject({
      allowed: false,
      code: "agy-cage-disabled",
      reason: expect.stringMatching(/group- or other-writable/),
    });

    // Valid protected file on disk enables the backend.
    chmodSync(cfgFile, 0o600);
    expect(evaluateAgyCagePolicy(req, validDeps(repoRoot, worktree, {
      operatorConfig: undefined,
      env: { XDG_CONFIG_HOME: xdgBad },
      laneWritableRoots: [worktree],
    }))).toMatchObject({
      allowed: true,
      backend: AGY_CAGE_BACKEND,
      model: "gemini-4-hydrogen-high",
    });
  });

  it("build-headless-only: accepts only Linux headless BUILD runs under profile agy", () => {
    const { repoRoot, worktree } = makeFixturePaths();
    const deps = validDeps(repoRoot, worktree);

    expect(evaluateAgyCagePolicy(validRequest(worktree, { headless: false }), deps)).toMatchObject({
      allowed: false,
      code: "agy-cage-unsupported-selector",
    });
    for (const activity of ["build", "Build", "review", "challenge", "interactive", ""]) {
      expect(evaluateAgyCagePolicy(validRequest(worktree, { activity }), deps)).toMatchObject({
        allowed: false,
        code: "agy-cage-unsupported-selector",
      });
    }
    for (const profile of ["claude", "codex", "muse", "vibe"]) {
      expect(evaluateAgyCagePolicy(validRequest(worktree, { profile }), deps)).toMatchObject({
        allowed: false,
        code: "agy-cage-unsupported-selector",
      });
    }
    for (const platform of ["darwin", "win32"] as const) {
      expect(evaluateAgyCagePolicy(validRequest(worktree), validDeps(repoRoot, worktree, { platform }))).toMatchObject({
        allowed: false,
        code: "agy-cage-unsupported-selector",
      });
    }
    for (const badReq of [
      validRequest(worktree, { laneName: "" }),
      validRequest(worktree, { laneName: "../escape" }),
      validRequest(worktree, { laneName: undefined as unknown as string }),
      validRequest(worktree, { laneName: 123 as unknown as string }),
      validRequest(worktree, { brief: "   " }),
      validRequest(worktree, { brief: "bad\0brief" }),
      validRequest(worktree, { conductor: "" }),
      validRequest(worktree, { conductor: "h-cond~sub" }),
      validRequest(worktree, { conductor: undefined as unknown as string }),
      validRequest(worktree, { conductor: { toString: () => "h-cond" } as unknown as string }),
    ]) {
      expect(evaluateAgyCagePolicy(badReq, deps)).toMatchObject({
        allowed: false,
        code: "agy-cage-unsupported-selector",
      });
    }

    expect(evaluateAgyCagePolicy(validRequest(worktree, { activity: "BUILD" }), deps)).toMatchObject({ allowed: true });
  });

  it("hydrogen-neon-exact: resolves only gemini-4-hydrogen-high and gemini-4-neon-high", () => {
    const { repoRoot, worktree } = makeFixturePaths();
    const deps = validDeps(repoRoot, worktree);

    for (const alias of ["gemini-4-hydrogen-high", "gemini-4-hydrogen", "hydrogen", "hydrogen-high"]) {
      expect(resolveAgyCageModel(alias)).toBe("gemini-4-hydrogen-high");
      expect(evaluateAgyCagePolicy(validRequest(worktree, { model: alias }), deps)).toMatchObject({
        allowed: true,
        model: "gemini-4-hydrogen-high",
      });
    }
    for (const alias of ["gemini-4-neon-high", "gemini-4-neon", "neon", "neon-high"]) {
      expect(resolveAgyCageModel(alias)).toBe("gemini-4-neon-high");
      expect(evaluateAgyCagePolicy(validRequest(worktree, { model: alias }), deps)).toMatchObject({
        allowed: true,
        model: "gemini-4-neon-high",
      });
    }
    expect(resolveAgyCageModel("gemini-4-hydrogen-high", "high")).toBe("gemini-4-hydrogen-high");

    for (const rejected of [
      undefined,
      "",
      "argon",
      "gemini-4-argon-high",
      "gemini-4-carbon",
      "gemini-3.8-flash",
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-xhigh",
      "claude-opus-5-5",
      "gpt-6.3-astra",
    ]) {
      expect(resolveAgyCageModel(rejected)).toBeUndefined();
      expect(evaluateAgyCagePolicy(validRequest(worktree, { model: rejected }), deps)).toMatchObject({
        allowed: false,
        code: "agy-cage-unsupported-model",
      });
    }

    for (const badEffort of ["low", "medium", "xhigh", "max"]) {
      expect(resolveAgyCageModel("gemini-4-hydrogen-high", badEffort)).toBeUndefined();
      expect(evaluateAgyCagePolicy(validRequest(worktree, { model: "gemini-4-hydrogen-high", effort: badEffort }), deps)).toMatchObject({
        allowed: false,
        code: "agy-cage-unsupported-model",
      });
    }
  });

  it("foreign-worktree-refused: rejects foreign repos, unregistered dirs, outside worktrees, and symlink aliases", () => {
    const { root, repoRoot, worktree, git } = initGitRepoWithWorktree();
    const baseDeps: AgyCagePolicyDeps = {
      platform: "linux",
      operatorConfig: {
        agyBuildBackend: AGY_CAGE_BACKEND,
        conductorRoots: { "h-cond": repoRoot },
        registeredWorktrees: [worktree],
      },
    };

    // Valid registered linked worktree inside conductor's repo succeeds.
    expect(evaluateAgyCagePolicy(validRequest(worktree), baseDeps)).toMatchObject({
      allowed: true,
      worktree,
      repoRoot,
      gitCommonDir: join(repoRoot, ".git"),
    });

    // Foreign Git repository worktree is refused.
    const foreign = initGitRepoWithWorktree();
    expect(evaluateAgyCagePolicy(validRequest(foreign.worktree), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });

    // Unregistered non-Git directory inside repo is refused.
    const unregistered = join(repoRoot, "tmp", "not-a-worktree");
    mkdirSync(unregistered, { recursive: true });
    expect(evaluateAgyCagePolicy(validRequest(unregistered), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });

    // Linked worktree physically outside conductor's repository root is refused.
    const outsideWorktree = join(root, "outside-wt");
    git(repoRoot, "worktree", "add", "-b", "feat/outside", outsideWorktree);
    expect(evaluateAgyCagePolicy(validRequest(realpathSync(outsideWorktree)), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });

    // Ambiguous symlink path alias to the valid worktree is refused.
    const aliasPath = join(repoRoot, "tmp", "wt-alias");
    symlinkSync(worktree, aliasPath);
    expect(evaluateAgyCagePolicy(validRequest(aliasPath), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });

    // Subdirectory inside a linked worktree is refused.
    const subDir = join(worktree, "packages");
    mkdirSync(subDir, { recursive: true });
    expect(evaluateAgyCagePolicy(validRequest(subDir), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });

    // Explicit registry exclusion, unregistered conductor, missing host config bindings,
    // Git-linked but unregistered worktree, and /tmp paths are refused.
    expect(evaluateAgyCagePolicy(validRequest(worktree), {
      ...baseDeps,
      registeredWorktrees: [],
    })).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });
    expect(evaluateAgyCagePolicy(validRequest(worktree, { conductor: "other-cond" }), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });
    expect(evaluateAgyCagePolicy(validRequest(worktree, { conductor: "toString" }), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });
    expect(evaluateAgyCagePolicy(validRequest(worktree), {
      platform: "linux",
      operatorConfig: {
        agyBuildBackend: AGY_CAGE_BACKEND,
        registeredWorktrees: [worktree],
      },
      conductorRepo: repoRoot,
    })).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });
    expect(evaluateAgyCagePolicy(validRequest(worktree), {
      platform: "linux",
      operatorConfig: {
        agyBuildBackend: AGY_CAGE_BACKEND,
        conductorRoots: { "h-cond": repoRoot },
      },
      registeredWorktrees: [worktree],
    })).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });
    const unregisteredLinkedWt = join(repoRoot, "tmp", "worktrees", "lane-unregistered");
    git(repoRoot, "worktree", "add", "-b", "feat/lane-unregistered", unregisteredLinkedWt);
    expect(evaluateAgyCagePolicy(validRequest(realpathSync(unregisteredLinkedWt)), baseDeps)).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });
    expect(evaluateAgyCagePolicy(validRequest("/tmp/agy-cage-forbidden"), {
      platform: "linux",
      operatorConfig: {
        agyBuildBackend: AGY_CAGE_BACKEND,
        conductorRoots: { "h-cond": repoRoot },
        registeredWorktrees: ["/tmp/agy-cage-forbidden"],
      },
    })).toMatchObject({
      allowed: false,
      code: "agy-cage-foreign-worktree-refused",
    });
  });

  it("main-checkout-refused: rejects the primary checkout on both real git and injected fixtures", () => {
    const { repoRoot, worktree } = initGitRepoWithWorktree();
    expect(evaluateAgyCagePolicy(validRequest(repoRoot), {
      platform: "linux",
      operatorConfig: {
        agyBuildBackend: AGY_CAGE_BACKEND,
        conductorRoots: { "h-cond": repoRoot },
        registeredWorktrees: [worktree],
      },
    })).toMatchObject({
      allowed: false,
      code: "agy-cage-main-checkout-refused",
    });

    const fixture = makeFixturePaths();
    expect(evaluateAgyCagePolicy(validRequest(fixture.repoRoot), validDeps(fixture.repoRoot, fixture.repoRoot, {
      inspectWorktree: () => ({
        worktree: fixture.repoRoot,
        repoRoot: fixture.repoRoot,
        gitCommonDir: join(fixture.repoRoot, ".git"),
        conductorCommonDir: join(fixture.repoRoot, ".git"),
        isMainCheckout: true,
        isLinkedWorktree: false,
      }),
    }))).toMatchObject({
      allowed: false,
      code: "agy-cage-main-checkout-refused",
    });
  });
});
