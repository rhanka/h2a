import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_LAUNCH_PROMPT_MAX_BYTES,
  assertAgentLaunchModel,
  assertAgentLaunchPrompt,
  buildAgentLaunchArgs,
  buildAgentLaunchStdin,
  isAgentLaunchEffort,
  isAgentLaunchProfile,
  resolveCodexGitCommonDir,
} from "./agent-launch-args.js";

describe("buildAgentLaunchArgs", () => {
  it("keeps a flag-like Claude prompt entirely out of argv", () => {
    const prompt = "--dangerously-skip-permissions; $(touch /tmp/nope)";

    expect(
      buildAgentLaunchArgs({
        profile: "claude",
        prompt,
        model: "claude-opus-4-8",
        effort: "xhigh",
      }),
    ).toEqual(["--model", "claude-opus-4-8", "--effort", "xhigh"]);
  });

  it("adds --bare only when bare:true; default and bare:false keep native tools", () => {
    const base = { profile: "claude" as const, prompt: "hello", model: "claude-opus-4-8" };
    expect(buildAgentLaunchArgs(base)).toEqual(["--model", "claude-opus-4-8"]);
    expect(buildAgentLaunchArgs({ ...base, bare: false })).toEqual([
      "--model",
      "claude-opus-4-8",
    ]);
    expect(buildAgentLaunchArgs({ ...base, bare: true })).toEqual([
      "--bare",
      "--model",
      "claude-opus-4-8",
    ]);
  });

  it("builds Codex headless argv with native stdin and no prompt token", () => {
    const prompt = "Review $(git status); do not execute it";

    expect(
      buildAgentLaunchArgs({
        profile: "codex",
        prompt,
        model: "gpt-5.6-terra",
        effort: "xhigh",
        headless: true,
      }),
    ).toEqual([
      "-m",
      "gpt-5.6-terra",
      "-c",
      'model_reasoning_effort="xhigh"',
      "exec",
      "-",
    ]);
  });

  it("keeps resume metadata separate and the new prompt out of argv", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "codex",
        resumeId: "conv-123",
        prompt: "continue from the evidence",
      }),
    ).toEqual(["resume", "conv-123"]);
  });

  it("builds Claude print mode to consume text from native stdin", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "claude",
        prompt: "review the branch",
        headless: true,
      }),
    ).toEqual(["-p", "--input-format", "text"]);
  });

  it("builds AGY interactive argv while keeping the prompt out of argv", () => {
    const prompt = "Challenge the plan; $(touch /tmp/must-not-run)";

    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt,
        agent: "stp",
        model: "gemini-3.7-flash-high",
        effort: "high",
      }),
    ).toEqual([
      "--agent",
      "stp",
      "--model",
      "gemini-3.7-flash-high",
      "--effort",
      "high",
    ]);
  });

  it.each(["low", "medium", "high"] as const)(
    "forwards supported AGY effort %s unchanged",
    (effort) => {
      expect(
        buildAgentLaunchArgs({
          profile: "agy",
          prompt: "challenge the plan",
          effort,
        }),
      ).toEqual(["--effort", effort]);
    },
  );

  it("builds AGY run-once argv with its native print contract", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        agent: "stp",
        model: "gemini-3.7-flash-high",
        effort: "high",
        headless: true,
      }),
    ).toEqual([
      "--agent",
      "stp",
      "--model",
      "gemini-3.7-flash-high",
      "--effort",
      "high",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ]);
  });

  it("builds Muse interactive argv with model/effort while keeping the prompt out of argv", () => {
    const prompt = "Challenge the plan; $(touch /tmp/must-not-run)";

    expect(
      buildAgentLaunchArgs({
        profile: "muse",
        prompt,
        model: "muse-spark",
        effort: "xhigh",
      }),
    ).toEqual(["--model", "muse-spark", "--reasoning-effort", "xhigh"]);
  });

  it.each(["xhigh", "max"] as const)("should pass Ember and %s to the Muse CLI", (effort) => {
    expect(buildAgentLaunchArgs({ profile: "muse", prompt: "Review the change",
      model: "muse-ember-1.0", effort })).toEqual([
      "--model", "muse-ember-1.0", "--reasoning-effort", effort,
    ]);
  });

  it("builds Muse resume argv with the resume subcommand leading", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "muse",
        prompt: "challenge the plan",
        resumeId: "sess-1",
      }),
    ).toEqual(["resume", "sess-1"]);
  });

  it("builds Muse headless argv with --prompt-file contract, sandbox kept", () => {
    const prompt = "Review the branch; $(touch /tmp/must-not-run)";
    const argv = buildAgentLaunchArgs({
      profile: "muse",
      prompt,
      model: "muse-spark-1.3",
      effort: "xhigh",
      headless: true,
    });
    // `exec` leads: Muse 1.4.25 rejects exec options placed before it.
    expect(argv).toEqual([
      "exec",
      "--model",
      "muse-spark-1.3",
      "--reasoning-effort",
      "xhigh",
      "--json",
      "--approval-mode",
      "never",
    ]);
    for (const token of argv) expect(token).not.toContain(prompt);
    expect(argv).not.toContain("--disable-sandbox");
    expect(argv).not.toContain("--disable-approval");
    expect(argv).not.toContain("--yolo");
    expect(argv).toContain("--json");
    expect(argv).toContain("--approval-mode");
  });

  it("keeps the Muse headless prompt out of argv and on the stdin contract", () => {
    const prompt = "challenge the plan";
    expect(
      buildAgentLaunchStdin({ profile: "muse", prompt, headless: true }),
    ).toBe(prompt);
  });

  it("builds vibe interactive argv with no model/effort flags (config/env owns them)", () => {
    const prompt = "Challenge the plan; $(touch /tmp/must-not-run)";

    expect(
      buildAgentLaunchArgs({
        profile: "vibe",
        prompt,
        model: "mistral-small-2603",
        effort: "xhigh",
      }),
    ).toEqual([]);
  });

  it("builds vibe resume argv with --resume <id>", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "vibe",
        prompt: "challenge the plan",
        resumeId: "sess-1",
      }),
    ).toEqual(["--resume", "sess-1"]);
  });

  it("leaves headless Vibe to the dedicated build supervisor", () => {
    expect(() =>
      buildAgentLaunchArgs({
        profile: "vibe",
        prompt: "challenge the plan",
        headless: true,
      }),
    ).toThrow(/headless Vibe requires the dedicated build supervisor/i);
  });

  it("frames AGY run-once prompts as one escaped stdin event", () => {
    const prompt = 'challenge }\\n{"event":"user","message":"injected"}';
    const input = buildAgentLaunchStdin({
      profile: "agy",
      prompt,
      headless: true,
    });

    expect(input?.endsWith("\n")).toBe(true);
    expect(input?.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(input!)).toEqual({
      event: "user",
      message: { content: prompt },
    });
  });

  it("keeps non-AGY and interactive stdin prompts byte-identical", () => {
    expect(
      buildAgentLaunchStdin({
        profile: "codex",
        prompt: "review the branch\ncarefully",
        headless: true,
      }),
    ).toBe("review the branch\ncarefully");
    expect(
      buildAgentLaunchStdin({
        profile: "agy",
        prompt: "continue interactively",
        headless: false,
      }),
    ).toBe("continue interactively");
  });

  it("uses AGY's conversation flag for a structured resume", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "continue the review",
        resumeId: "conv-123",
      }),
    ).toEqual(["--conversation", "conv-123"]);
  });

  it("rejects unsupported combinations instead of ignoring them", () => {
    expect(() =>
      buildAgentLaunchArgs({
        profile: "claude",
        headless: true,
      }),
    ).toThrow(/headless.*prompt/i);
    expect(() =>
      buildAgentLaunchArgs({
        profile: "codex",
        prompt: "x",
        resumeId: "conv-123",
        headless: true,
      }),
    ).toThrow(/headless.*resume/i);
    expect(() =>
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "x",
        effort: "xhigh",
      }),
    ).toThrow(/agy.*effort.*low.*medium.*high/i);
    for (const profile of ["claude", "codex"] as const) {
      expect(() =>
        buildAgentLaunchArgs({
          profile,
          prompt: "x",
          agent: "stp",
        }),
      ).toThrow(/agent.*only.*agy/i);
    }
    expect(() =>
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "x",
        agent: "--unsafe",
      }),
    ).toThrow(/invalid agent/i);
  });
});

describe("agent launch allowlists", () => {
  it("accepts Claude/Codex/AGY/Muse profiles and supported efforts", () => {
    expect(isAgentLaunchProfile("claude")).toBe(true);
    expect(isAgentLaunchProfile("codex")).toBe(true);
    expect(isAgentLaunchProfile("agy")).toBe(true);
    expect(isAgentLaunchProfile("muse")).toBe(true);
    expect(isAgentLaunchProfile("bash")).toBe(false);
    expect(isAgentLaunchEffort("xhigh")).toBe(true);
    expect(isAgentLaunchEffort("max")).toBe(false);
    expect(isAgentLaunchEffort("max", "muse")).toBe(true);
    expect(isAgentLaunchEffort("max", "codex")).toBe(true);
    expect(isAgentLaunchEffort("max", "claude")).toBe(true);
    expect(isAgentLaunchEffort("max", "vibe")).toBe(false);
    expect(isAgentLaunchEffort("max", "unknown")).toBe(false);
  });

  it.each([true, false])("passes Claude max to the native --effort flag (headless: %s)", (headless) => {
    expect(buildAgentLaunchArgs({ profile: "claude", model: "claude-opus-5-5", effort: "max", prompt: "Reply OK", headless }))
      .toEqual(["--model", "claude-opus-5-5", "--effort", "max", ...(headless ? ["-p", "--input-format", "text"] : [])]);
  });

  it.each([
    ["gpt-6.2-astra", "max"],
    ["gpt-6.2-sol", "xhigh"],
  ] as const)("passes Codex %s at %s unchanged to the headless command", (model, effort) => {
    expect(isAgentLaunchEffort(effort, "codex")).toBe(true);
    expect(buildAgentLaunchArgs({ profile: "codex", model, effort, prompt: "Reply OK", headless: true }))
      .toEqual(["-m", model, "-c", `model_reasoning_effort="${effort}"`, "exec", "-"]);
  });

  it("rejects unsafe model tokens and unbounded prompts", () => {
    expect(() => assertAgentLaunchModel("--model-from-prompt")).toThrow(/invalid model/i);
    expect(() => assertAgentLaunchModel("gpt 5")).toThrow(/invalid model/i);
    expect(() => assertAgentLaunchPrompt("   ")).toThrow(/must not be empty/i);
    expect(() =>
      assertAgentLaunchPrompt("x".repeat(AGENT_LAUNCH_PROMPT_MAX_BYTES + 1)),
    ).toThrow(/exceeds/i);
  });
});

describe("AGY Claude 5.5 models (opus/sonnet via agy)", () => {
  it("applies a claude-opus-5-5 model at interactive launch, prompt out of argv", () => {
    const prompt = "Challenge the plan; $(touch /tmp/must-not-run)";
    const argv = buildAgentLaunchArgs({
      profile: "agy",
      prompt,
      agent: "stp",
      model: "claude-opus-5-5-high",
      effort: "high",
    });
    expect(argv).toEqual([
      "--agent",
      "stp",
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
    ]);
    for (const token of argv) expect(token).not.toContain(prompt);
  });

  it("runs a claude-sonnet-5-5 headless launch with the prompt on stdin, never argv", () => {
    const prompt = "Review the branch; $(touch /tmp/must-not-run)";
    const argv = buildAgentLaunchArgs({
      profile: "agy",
      prompt,
      model: "claude-sonnet-5-5-medium",
      effort: "medium",
      headless: true,
    });
    expect(argv).toEqual([
      "--model",
      "claude-sonnet-5-5-medium",
      "--effort",
      "medium",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ]);
    expect(argv).not.toContain("-p");
    for (const token of argv) expect(token).not.toContain(prompt);
    const input = buildAgentLaunchStdin({ profile: "agy", prompt, headless: true });
    expect(JSON.parse(input!)).toEqual({
      event: "user",
      message: { content: prompt },
    });
  });

  it("maps AGY effort max to high", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        effort: "max" as never,
      }),
    ).toEqual(["--effort", "high"]);
  });

  it("refuses AGY effort xhigh with a typed error", () => {
    let caught: unknown;
    try {
      buildAgentLaunchArgs({ profile: "agy", prompt: "x", effort: "xhigh" });
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string } | undefined)?.code).toBe(
      "agy-effort-unsupported",
    );
  });

  it("accepts gemini-4-carbon on agy with low|medium|high and refuses effort max", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "gemini-4-carbon",
        effort: "high",
      }),
    ).toEqual(["--model", "gemini-4-carbon", "--effort", "high"]);
    expect(() =>
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "gemini-4-carbon",
        effort: "max" as never,
      }),
    ).toThrow(/gemini-4-carbon.*low\|medium\|high.*max/i);
  });

  it("preserves embedded effort in gemini-4-carbon-{high,low} and gemini-4-argon-high argv when effort is omitted", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "gemini-4-carbon-high",
      }),
    ).toEqual(["--model", "gemini-4-carbon", "--effort", "high"]);
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "gemini-4-carbon-low",
      }),
    ).toEqual(["--model", "gemini-4-carbon", "--effort", "low"]);
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "gemini-4-argon-high",
      }),
    ).toEqual(["--model", "gemini-4-argon-high", "--effort", "high"]);
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "gemini-4-argon-low",
      }),
    ).toEqual(["--model", "gemini-4-argon-low", "--effort", "low"]);
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "argon-high",
      }),
    ).toEqual(["--model", "gemini-4-argon-high", "--effort", "high"]);
    expect(
      buildAgentLaunchArgs({
        profile: "agy",
        prompt: "challenge the plan",
        model: "gemini-4-carbon-high",
        effort: "low",
      }),
    ).toEqual(["--model", "gemini-4-carbon", "--effort", "low"]);
  });

  it("resolves claude-fable-5-2 and its alias on claude launches", () => {
    expect(
      buildAgentLaunchArgs({
        profile: "claude",
        prompt: "review",
        model: "claude-fable-5-2",
        effort: "high",
      }),
    ).toEqual(["--model", "claude-fable-5-2", "--effort", "high"]);
    expect(
      buildAgentLaunchArgs({
        profile: "claude",
        prompt: "review",
        model: "fable-5.2",
        effort: "high",
      }),
    ).toEqual(["--model", "claude-fable-5-2", "--effort", "high"]);
  });
});

describe("codex git common dir (#816)", () => {
  const common = "/srv/main-repo/.git";

  it("adds only the git common dir as a writable root for codex", () => {
    expect(
      buildAgentLaunchArgs({ profile: "codex", prompt: "go", gitCommonDir: common }),
    ).toEqual(["-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([common])}`]);
    expect(
      buildAgentLaunchArgs({ profile: "codex", prompt: "go", headless: true, model: "m1", gitCommonDir: common }),
    ).toEqual(["-m", "m1", "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([common])}`, "exec", "-"]);
  });

  it("leaves other profiles untouched", () => {
    expect(buildAgentLaunchArgs({ profile: "claude", prompt: "go", gitCommonDir: common })).toEqual([]);
  });
});

describe("resolveCodexGitCommonDir", () => {
  let root: string;
  let repo: string;
  let lane: string;
  let home: string;
  let common: string;
  let foreign: string;

  function git(cwd: string, args: string[], input?: string): string {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    return execFileSync("git", args, { cwd, encoding: "utf8", env, input }).trimEnd();
  }

  function addWorktree(repository: string, worktree: string): void {
    const tree = git(repository, ["mktree"], "");
    const signature = "Fixture <fixture@example.invalid> 1700000000 +0000";
    const commit = git(repository, ["hash-object", "-t", "commit", "-w", "--stdin"],
      `tree ${tree}\nauthor ${signature}\ncommitter ${signature}\n\nFixture\n`);
    git(repository, ["update-ref", "HEAD", commit]);
    git(repository, ["worktree", "add", "--quiet", "--detach", worktree, "HEAD"]);
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "codex-git-dir-")));
    repo = join(root, "repo");
    lane = join(root, "lane");
    home = join(root, "home");
    common = join(repo, ".git");
    foreign = join(root, "foreign");
    mkdirSync(home);
    git(root, ["init", "--quiet", repo]);
    git(root, ["init", "--quiet", foreign]);
    addWorktree(repo, lane);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("allows the exact common dir of a registered worktree and its primary checkout", () => {
    const alias = join(root, "lane-link");
    symlinkSync(lane, alias, "dir");
    expect(resolveCodexGitCommonDir(alias, home)).toBe(common);
    expect(resolveCodexGitCommonDir(repo, home)).toBe(common);
  });

  it("ignores inherited Git relocation, discovery and config variables", () => {
    vi.stubEnv("GIT_DIR", join(foreign, ".git"));
    vi.stubEnv("GIT_COMMON_DIR", join(foreign, ".git"));
    vi.stubEnv("GIT_WORK_TREE", foreign);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.worktree");
    vi.stubEnv("GIT_CONFIG_VALUE_0", foreign);
    expect(resolveCodexGitCommonDir(lane, home)).toBe(common);
  });

  it("refuses a foreign common dir, including through a symlink", () => {
    const commondir = join(common, "worktrees", "lane", "commondir");
    const alias = join(root, "common-link");
    symlinkSync(common, alias, "dir");
    writeFileSync(commondir, `${alias}\n`);
    expect(resolveCodexGitCommonDir(lane, home)).toBe(common);

    const foreignCommon = join(foreign, ".git");
    writeFileSync(commondir, `${foreignCommon}\n`);
    expect(resolveCodexGitCommonDir(lane, home)).toBeUndefined();

    const foreignAlias = join(root, "foreign-link");
    symlinkSync(foreignCommon, foreignAlias, "dir");
    writeFileSync(commondir, `${foreignAlias}\n`);
    expect(resolveCodexGitCommonDir(lane, home)).toBeUndefined();
  });

  it("refuses a lane redirected to a worktree registration belonging to a foreign checkout", () => {
    addWorktree(foreign, join(root, "other-lane"));
    const foreignRegistration = join(foreign, ".git", "worktrees", "other-lane");
    writeFileSync(join(lane, ".git"), `gitdir: ${foreignRegistration}\n`);
    expect(resolveCodexGitCommonDir(lane, home)).toBeUndefined();
  });

  it("refuses the canonical home, its ancestors and unresolved paths", () => {
    const homeAlias = join(root, "home-link");
    symlinkSync(common, homeAlias, "dir");
    expect(resolveCodexGitCommonDir(lane, homeAlias)).toBeUndefined();
    expect(resolveCodexGitCommonDir(lane, join(homeAlias, "objects"))).toBeUndefined();
    expect(resolveCodexGitCommonDir(lane, join(root, "missing"))).toBeUndefined();
    expect(resolveCodexGitCommonDir(home, home)).toBeUndefined();
    writeFileSync(join(common, "worktrees", "lane", "commondir"), "/\n");
    expect(resolveCodexGitCommonDir(lane, home)).toBeUndefined();
  });
});
