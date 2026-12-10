import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firstParentWindow, N_MAX_FIRST_PARENT, proveIntegration } from "./wt-reap-proof.js";
import {
  PR_BOUND_REFUSALS,
  proveIntegrationPrBound,
  resolvePrReference,
  type PrBoundInput,
  type PrBoundRefusal,
} from "./wt-reap-proof-pr.js";

/**
 * Increment 2b — PR binding and the closed refusal vocabulary.
 *
 * Increment 2a (`wt-reap-proof.ts`) is the pure ancestry/tree judge. This
 * suite pins the caller-facing half built on top of it: a lane may only be
 * read as integrated when a recorded PR reference binds to the lane tip,
 * the `N_max = 50` boundary is inclusive (ruling Q4), and every refusal is
 * one of five closed strings. Nothing here renames, removes or writes a
 * ledger row: the reap stays OFF and these functions only return verdicts.
 *
 * Every fixture repository is created by this suite, inside a throwaway
 * directory under `H2A_TEST_STATE_ROOT`, with a pinned git identity and a
 * global config of /dev/null, and removed in `afterEach`. The recorded PR
 * reference of a fixture is a plain git ref (`refs/pull/<n>/head`) created
 * by the test itself, because resolution must work with no network and no
 * host state.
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
  const root = realpathSync(mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "wt-reap-proof-pr-")));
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

/** Land exactly the lane tree as one squashed commit on a fresh target branch. */
function squashOnto(repo: string, branch: string, base: string, lane: string, message: string): string {
  expect(git(repo, "checkout", "-q", "-b", branch, base).status).toBe(0);
  expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
  expect(git(repo, "commit", "-q", "-m", message).status).toBe(0);
  return gitOk(repo, "rev-parse", "HEAD");
}

/** Record the fixture PR head ref, as a merged PR would leave it resolvable. */
function recordPrHead(repo: string, number: number, oid: string): string {
  const ref = `refs/pull/${number}/head`;
  expect(git(repo, "update-ref", ref, oid).status).toBe(0);
  return ref;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("proveIntegrationPrBound (PR binding over the 2a proof)", () => {
  it("no recorded PR reference is manual_review_required, never a silent ancestry-only pass", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");

    // The 2a ancestry judge alone passes this lane (Mode A direct ancestry)…
    expect(proveIntegration(repo, lane, base).verdict).toBe("eligible");
    // …but PR-bound, an absent reference binds nothing and passes nothing.
    const inputs: PrBoundInput[] = [
      {},
      { prReference: undefined },
      { prReference: null },
      { prReference: "" },
      { prReference: "   " },
    ];
    for (const input of inputs) {
      expect(proveIntegrationPrBound(repo, lane, base, input)).toEqual({
        verdict: "manual_review_required",
        manual: true,
        reason: "no_pr_reference",
      });
    }
    expect(proveIntegrationPrBound(repo, lane, base)).toEqual({
      verdict: "manual_review_required",
      manual: true,
      reason: "no_pr_reference",
    });
  });

  it("an unresolvable PR reference is manual_review_required with reason no_pr_reference", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");

    // Resolution itself is part of the binding: a reference the repository
    // cannot resolve to a commit binds nothing, in every recorded form.
    for (const ref of ["refs/pull/999/head", "#999", "999", "no-such-ref-anywhere", "-leading-dash", "bad\0ref"]) {
      expect(resolvePrReference(repo, ref)).toBeUndefined();
      expect(proveIntegrationPrBound(repo, lane, base, { prReference: ref })).toEqual({
        verdict: "manual_review_required",
        manual: true,
        reason: "no_pr_reference",
      });
    }
    expect(resolvePrReference(repo, null)).toBeUndefined();
    expect(resolvePrReference(repo, undefined)).toBeUndefined();

    // The resolvable forms of the same recorded reference all land on the lane tip.
    recordPrHead(repo, 7, lane);
    for (const ref of ["7", "#7", "refs/pull/7/head", lane, "main"]) {
      expect(resolvePrReference(repo, ref)).toBe(lane);
    }
  });

  it("exactly 50 first-parent commits reaching base_oid counts as within the cap", () => {
    // Pure boundary first (ruling Q4): 50 candidates plus the base anchor is
    // legal; one candidate more, or 51 entries with no anchor, is not.
    const oid = (index: number): string => index.toString(16).padStart(40, "0");
    const oids = Array.from({ length: N_MAX_FIRST_PARENT + 1 }, (_, i) => oid(i));
    const baseAtAnchor = oids[N_MAX_FIRST_PARENT]!;
    const window = firstParentWindow(oids, baseAtAnchor);
    expect(typeof window).not.toBe("string");
    if (typeof window !== "string") expect(window).toHaveLength(N_MAX_FIRST_PARENT);
    expect(firstParentWindow([...oids, oid(99)], oid(99))).toBe("cap_exceeded");
    expect(firstParentWindow(oids, oid(1234))).toBe("cap_exceeded");
    expect(firstParentWindow(oids.slice(0, 3), oid(1234))).toBe("no_match");

    // Then end to end: 49 filler commits and the squash commit itself make
    // exactly 50 post-base first-parent commits on the target, base reached.
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");
    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    for (let index = 0; index < N_MAX_FIRST_PARENT - 1; index += 1) {
      commit(repo, "filler.txt", `${index}\n`, `filler ${index}`);
    }
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);
    // 50 post-base commits + base itself = 51 first-parent entries.
    expect(gitOk(repo, "rev-list", "--first-parent", "--count", "target-main")).toBe(
      String(N_MAX_FIRST_PARENT + 1),
    );
    recordPrHead(repo, 21, lane);

    expect(
      proveIntegrationPrBound(repo, lane, base, { targetMain: "target-main", prReference: "21" }),
    ).toEqual({
      verdict: "eligible",
      manual: false,
      mode: "squash",
      detail: "target_main_contains_pre_oid",
    });
  });

  it("a merge commit inside the window is compared on the first-parent tree only", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");
    const squash = squashOnto(repo, "target-main", base, lane, "squash the lane");

    // A merge commit lands on top of the squash commit: its second parent is
    // a side commit that is NOT on the first-parent chain.
    expect(git(repo, "checkout", "-q", "-b", "side", squash).status).toBe(0);
    const sideCommit = commit(repo, "side.txt", "side\n", "side work");
    expect(git(repo, "checkout", "-q", "target-main").status).toBe(0);
    expect(git(repo, "merge", "-q", "--no-ff", "-m", "merge side", "side").status).toBe(0);
    const mergeCommit = gitOk(repo, "rev-parse", "HEAD");

    // Fixture sanity: the merge commit has two parents, and the first-parent
    // walk sees the merge commit and the squash commit but never the side one.
    expect(gitOk(repo, "rev-list", "--parents", "--max-count=1", mergeCommit).split(" ")).toHaveLength(3);
    const firstParent = gitOk(repo, "rev-list", "--first-parent", "target-main").split("\n");
    expect(firstParent).toContain(mergeCommit);
    expect(firstParent).toContain(squash);
    expect(firstParent).not.toContain(sideCommit);

    recordPrHead(repo, 22, lane);
    // The merge commit is inside the window and is judged on its own tree —
    // the first-parent result — while the unique linear squash point below
    // it proves the squash happened. The second parent is never walked.
    expect(
      proveIntegrationPrBound(repo, lane, base, { targetMain: "target-main", prReference: "22" }),
    ).toEqual({
      verdict: "eligible",
      manual: false,
      mode: "squash",
      detail: "target_main_contains_pre_oid",
    });
  });

  it("a PR-bound squashed lane is eligible through the recorded PR head", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");
    squashOnto(repo, "target-main", base, lane, "squash the lane");
    recordPrHead(repo, 18, lane);

    expect(
      proveIntegrationPrBound(repo, lane, base, { targetMain: "target-main", prReference: "#18" }),
    ).toEqual({
      verdict: "eligible",
      manual: false,
      mode: "squash",
      detail: "target_main_contains_pre_oid",
    });
  });

  it("a PR-bound lane merged by ancestry is eligible (Mode A)", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");
    recordPrHead(repo, 19, lane);

    expect(proveIntegrationPrBound(repo, lane, base, { prReference: "refs/pull/19/head" })).toEqual({
      verdict: "eligible",
      manual: false,
      mode: "direct",
      detail: "target_main_contains_pre_oid",
    });
  });

  it("work added after the recorded PR head is post_squash_edit, never eligible", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const prHead = commit(repo, "lane.txt", "lane at PR time\n", "lane work at PR head");
    // The lane moved on after the PR head was recorded; that extra work was
    // never part of the integration the squash commit carries.
    const lane = commit(repo, "lane.txt", "lane plus later work\n", "extra lane work");
    squashOnto(repo, "target-main", base, prHead, "squash the PR head");
    recordPrHead(repo, 23, prHead);

    expect(
      proveIntegrationPrBound(repo, lane, base, { targetMain: "target-main", prReference: "23" }),
    ).toEqual({ verdict: "manual_review_required", manual: true, reason: "post_squash_edit" });
    // And the lane as recorded at PR time is exactly what integrated.
    expect(
      proveIntegrationPrBound(repo, prHead, base, { targetMain: "target-main", prReference: "23" }).verdict,
    ).toBe("eligible");
  });

  it("a duplicate squash under a recorded PR is ambiguous_match", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");
    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "squash the lane").status).toBe(0);
    expect(git(repo, "rm", "-q", "lane.txt").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "revert the squash").status).toBe(0);
    expect(git(repo, "merge", "-q", "--squash", lane).status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "re-apply the squash").status).toBe(0);
    recordPrHead(repo, 24, lane);

    expect(
      proveIntegrationPrBound(repo, lane, base, { targetMain: "target-main", prReference: "24" }),
    ).toEqual({ verdict: "manual_review_required", manual: true, reason: "ambiguous_match" });
  });

  it("a PR-bound lane that was never integrated is no_match", () => {
    const repo = fixtureRepo();
    const base = commit(repo, "base.txt", "base\n", "base");
    const lane = commit(repo, "lane.txt", "lane\n", "lane work");
    expect(git(repo, "checkout", "-q", "-b", "target-main", base).status).toBe(0);
    commit(repo, "other.txt", "other\n", "unrelated target work");
    recordPrHead(repo, 25, lane);

    expect(
      proveIntegrationPrBound(repo, lane, base, { targetMain: "target-main", prReference: "25" }),
    ).toEqual({ verdict: "manual_review_required", manual: true, reason: "no_match" });
  });

  it("every refusal reason is a closed string union member, asserted exhaustively", () => {
    const expected: readonly PrBoundRefusal[] = [
      "no_pr_reference",
      "cap_exceeded",
      "no_match",
      "ambiguous_match",
      "post_squash_edit",
    ];
    // Runtime: the exported closed list is exactly the five spec strings.
    expect(PR_BOUND_REFUSALS).toEqual(expected);
    expect(new Set(PR_BOUND_REFUSALS).size).toBe(expected.length);
    // Compile time: this record must cover the union member for member, so
    // adding a reason to PrBoundRefusal without covering it here fails tsc.
    const coverage: Record<PrBoundRefusal, string> = {
      no_pr_reference: "no recorded or resolvable PR reference binds this lane",
      cap_exceeded: "base_oid not reached within the inclusive N_max window",
      no_match: "no candidate in the window carries the lane",
      ambiguous_match: "more than one candidate in the window carries the lane",
      post_squash_edit: "the recorded PR head integrated, the lane then gained work",
    };
    for (const reason of PR_BOUND_REFUSALS) {
      expect(typeof reason).toBe("string");
      expect(expected).toContain(reason);
      expect(coverage[reason].length).toBeGreaterThan(0);
    }
    expect(Object.keys(coverage).sort()).toEqual([...expected].sort());
  });
});
