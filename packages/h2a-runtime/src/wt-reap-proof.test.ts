import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { N_MAX_FIRST_PARENT, proveIntegration } from "./wt-reap-proof.js";

/**
 * Increment 2a — the squash-safe integration proof, ancestry half.
 *
 * Every fixture repository below is created by this suite, inside a throwaway
 * directory under `H2A_TEST_STATE_ROOT`, and removed in `afterEach`. No test
 * reads or writes a real repository, a real lane, or anything under the owner's
 * worktrees. Git runs with a pinned identity and a global config of /dev/null,
 * so a machine's aliases or hooks cannot decide a verdict.
 */

const created: string[] = [];

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});

/** A throwaway repository: the fixture root itself is the primary worktree. */
function fixtureRepo(): string {
  const root = realpathSync(mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "wt-reap-proof-")));
  created.push(root);
  expect(git(root, "init", "-q", "-b", "main").status).toBe(0);
  return root;
}

function git(cwd: string, ...args: string[]) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
}

function gitOk(cwd: string, ...args: string[]): string {
  const run = git(cwd, ...args);
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout.trim();
}

/** Write one tracked file and commit it; returns the new commit id. */
function commit(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content);
  expect(git(cwd, "add", file).status).toBe(0);
  expect(git(cwd, "commit", "-q", "-m", message).status).toBe(0);
  return gitOk(cwd, "rev-parse", "HEAD");
}

/**
 * Every path under `dir`, relative to it, with file sizes, for untouched checks.
 * The top-level `tmp/` subtree is excluded: it is the sanctioned scratch area
 * (ruling Q2), where the proof may allocate and remove directories, including
 * the empty parents `scopedTempDir` leaves behind. File mtimes are excluded:
 * git may refresh a loose object's mtime on read, which is not mutation.
 */
function snapshot(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const name of readdirSync(current).sort()) {
      if (prefix === "" && name === "tmp") continue;
      const full = join(current, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const info = statSync(full);
      lines.push(info.isDirectory() ? `dir ${rel}` : `file ${rel} ${info.size}`);
      if (info.isDirectory()) walk(full, rel);
    }
  };
  walk(dir, "");
  return lines.join("\n");
}

/** Record refs and loose objects under the COMMON git dir, not a guessed `.git/objects`. */
function repoState(dir: string): string {
  const objectsDir = join(gitOk(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"), "objects");
  const objects = readdirSync(objectsDir)
    .filter((name) => !["info", "pack", "tmp"].includes(name))
    .sort()
    .map((name) => `${name}:${readdirSync(join(objectsDir, name)).sort().join(",")}`)
    .join("|");
  return `${gitOk(dir, "for-each-ref")}\n--\n${objects}`;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("proveIntegration (squash-safe ancestry proof)", () => {
  it("direct ancestry on <target_main> is eligible (Mode A)", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");

    expect(proveIntegration(repo, lane, base)).toEqual({
      verdict: "eligible",
      manual: false,
      mode: "direct",
      detail: "target_main_contains_pre_oid",
    });
    // A lane whose pre_oid the target still carries is the cheap, unambiguous case.
    expect(proveIntegration(repo, lane, base, { targetMain: "main" }).verdict).toBe("eligible");
  });

  it("a squashed lane is proven by unique tree equivalence (Mode B)", () => {
    const repo = fixtureRepo();
    commit(repo, "base.txt", "base\n", "base");
    const base = gitOk(repo, "rev-parse", "HEAD");
    // The lane's own history, which the target will never contain.
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");
    commit(repo, "lane.txt", "lane and more\n", "lane work 2");

    // Land exactly the lane's tree as one squashed commit on the target.
    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);

    expect(proveIntegration(repo, lane, base, { targetMain: "target-main", revision: "target-main" })).toEqual({
      verdict: "eligible",
      manual: false,
      mode: "squash",
      detail: "target_main_contains_pre_oid",
    });

    // Once the squashed commit is the target itself, it is the only match in the window.
    gitOk(repo, "checkout", "-q", "target-main");
    expect(
      proveIntegration(repo, lane, base, { targetMain: "target-main", revision: "target-main" }).verdict,
    ).toBe("eligible");
  });

  it("a duplicate squash is manual_review_required (match_count >= 2)", () => {
    const repo = fixtureRepo();
    commit(repo, "base.txt", "base\n", "base");
    const base = gitOk(repo, "rev-parse", "HEAD");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");

    // The same lane landed twice: reverting and re-applying leaves two commits in
    // the window that each carry the lane's tree, so the proof cannot pick one.
    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);
    expect(git(repo, "rm", "-q", "lane.txt").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "revert the squash").status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "re-apply the squash").status).toBe(0);

    expect(
      proveIntegration(repo, lane, base, { targetMain: "target-main", revision: "target-main" }),
    ).toEqual({ verdict: "manual_review_required", manual: true, reason: "ambiguous_match" });
  });

  it("a lane with an extra post-squash edit is manual_review_required (zero false positive)", () => {
    const repo = fixtureRepo();
    commit(repo, "base.txt", "base\n", "base");
    const base = gitOk(repo, "rev-parse", "HEAD");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");

    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);
    commit(repo, "lane.txt", "an edit made after the squash\n", "post-squash edit");

    expect(proveIntegration(repo, lane, base, { targetMain: "target-main", revision: "target-main" })).toEqual({
      verdict: "manual_review_required",
      manual: true,
      reason: "no_match",
    });
  });

  it("pre_oid == base_oid is refused as no_match (a lane carrying no work is never an integration)", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    // pre_oid == base_oid is a degenerate lane: it can never be an integration.
    expect(proveIntegration(repo, base, base, { targetMain: "main" })).toEqual({
      verdict: "manual_review_required", manual: true, reason: "no_match",
    });
  });

  it("a revision that is not targetMain is manual_review_required with no_pr_reference", () => {
    const repo = fixtureRepo();
    commit(repo, "base.txt", "base\n", "base");
    const base = gitOk(repo, "rev-parse", "HEAD");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");

    // The squash proof holds on target-main, but `main` still points at the lane
    // itself: proving `main` must never pass for a proof of `target-main`.
    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);

    expect(proveIntegration(repo, lane, base, { targetMain: "target-main", revision: "main" })).toEqual({
      verdict: "manual_review_required", manual: true, reason: "no_pr_reference",
    });
  });

  it("reaching the 50-commit cap before base_oid is manual_review_required, never unbounded", () => {
    const repo = fixtureRepo();
    commit(repo, "base.txt", "base\n", "base");
    const base = gitOk(repo, "rev-parse", "HEAD");
    const lane = commit(repo, "lane.txt", "lane\n", "lane");

    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);
    // Push base_oid out of the 51-commit window: the walk can no longer anchor it.
    for (let index = 0; index < N_MAX_FIRST_PARENT + 5; index += 1) {
      commit(repo, "filler.txt", `${index}\n`, `filler ${index}`);
    }
    // base + squash + (N_MAX + 5) filler commits = N_MAX + 7 on the target.
    expect(gitOk(repo, "rev-list", "--first-parent", "--count", "target-main")).toBe(
      String(N_MAX_FIRST_PARENT + 7),
    );

    expect(proveIntegration(repo, lane, base, { targetMain: "target-main", revision: "target-main" })).toEqual({
      verdict: "manual_review_required",
      manual: true,
      reason: "cap_exceeded",
    });
  });

  it("the merge-tree proof runs with zero mutation of the repository (objects written to scratch only)", () => {
    const repo = fixtureRepo();
    commit(repo, "base.txt", "base\n", "base");
    const base = gitOk(repo, "rev-parse", "HEAD");
    const lane = commit(repo, "lane.txt", "lane\n", "lane");
    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);

    const state = repoState(repo);
    const worktree = snapshot(repo);

    expect(
      proveIntegration(repo, lane, base, { targetMain: "target-main", revision: "target-main" }).verdict,
    ).toBe("eligible");

    // Nothing moved: no ref written, no loose object added, no working file touched.
    expect(repoState(repo)).toBe(state);
    expect(snapshot(repo)).toBe(worktree);
    // The scratch object directory the proof was handed is gone, not left behind.
    const leftover = join(realpathSync(repo), "tmp", ".h2a-tmp", "wt-reap-mt");
    expect(existsSync(leftover)).toBe(false);
  });

  it("an unresolvable revision is manual_review_required with no_pr_reference", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane");

    expect(proveIntegration(repo, lane, base, { targetMain: "no-such-branch-anywhere" })).toEqual({
      verdict: "manual_review_required",
      manual: true,
      reason: "no_pr_reference",
    });
  });

  it("a pre_oid the repository does not hold is manual_review_required, never a pass", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    commit(repo, "lane.txt", "lane\n", "lane");
    const ghost = "0123456789abcdef0123456789abcdef01234567";

    expect(proveIntegration(repo, ghost, base)).toEqual({
      verdict: "manual_review_required",
      manual: true,
      reason: "no_match",
    });
  });

  it("a sidecar file is left untouched by the proof", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane");
    copyFileSync(join(repo, "lane.txt"), join(repo, "lane.txt.bak"));
    const before = snapshot(repo);

    expect(proveIntegration(repo, lane, base).verdict).toBe("eligible");
    expect(snapshot(repo)).toBe(before);
  });
});
