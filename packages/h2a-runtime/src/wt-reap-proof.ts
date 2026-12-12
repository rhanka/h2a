/**
 * Lot 2a — H-WT-REAP, increment 2a: the SQUASH-SAFE INTEGRATION PROOF (ancestry half).
 *
 * "Merged only" is the owner decision implemented here: a terminated lane may be
 * deleted only when its work is provably already on the target branch. The proof
 * answers that question and nothing else — no rename, no ref, no removal, no
 * ledger row — and only ever returns a verdict, so the reap stays OFF.
 *
 * Mode A: the target contains `preOid`, so no work can be lost. Mode B: the lane
 * was squash-merged, so its own commits are absent; the target's first-parent
 * window is walked back to `baseOid` and the comparison runs through
 * `git merge-tree --write-tree`, the only judge. Anything else is a manual
 * refusal, and `N_MAX_FIRST_PARENT` is inclusive per architect ruling Q4.
 *
 * Zero mutation is testable: `merge-tree` runs with `GIT_OBJECT_DIRECTORY` on a
 * per-proof scratch directory from `scopedTempDir` (never host temp, never the
 * git dir), the real objects arrive as read-only alternates, and the scratch tree
 * is removed unconditionally in `finally` (ruling Q2).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { scopedTempDir } from "./scoped-temp.mjs";

/** Inclusive cap of post-`baseOid` first-parent candidates a squash proof may walk. */
export const N_MAX_FIRST_PARENT = 50;

/**
 * The closed refusal vocabulary of the ancestry proof. `post_squash_edit` is
 * deliberately absent: 2a cannot distinguish "edited after the squash" from "never
 * integrated" and refuses both as `no_match`; increment 2b owns that refinement.
 */
export type IntegrationRefusal = "no_pr_reference" | "cap_exceeded" | "no_match" | "ambiguous_match";

/** What the ancestry half concluded; `eligible` authorizes nothing on its own. */
export type IntegrationProof =
  | Readonly<{ verdict: "eligible"; manual: false; mode: "direct" | "squash"; detail: "target_main_contains_pre_oid" }>
  | Readonly<{ verdict: "manual_review_required"; manual: true; reason: IntegrationRefusal }>;

export type IntegrationProofInput = Readonly<{
  /** Branch the lane claimed integration into (default `main`); `revision` is the walked tip. */
  targetMain?: string;
  revision?: string;
}>;

const OID = /^[0-9a-f]{40,64}$/;

/** A refusal is always manual: the conductor decides, never this module. */
const refuse = (reason: IntegrationRefusal): IntegrationProof =>
  ({ verdict: "manual_review_required", manual: true, reason });

/** The only two shapes that authorize anything, and only downstream. */
const eligible = (mode: "direct" | "squash"): IntegrationProof =>
  ({ verdict: "eligible", manual: false, mode, detail: "target_main_contains_pre_oid" });

/** Run one git command in `cwd`; `env` carries scratch objects for `merge-tree` only. */
function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
  const run = spawnSync("git", [...args], { cwd, encoding: "utf8", env: env ?? process.env });
  return { status: run.status, stdout: run.stdout ?? "" };
}

/** Resolve a revision to a commit (or `^{tree}`) id, or undefined when git cannot. */
function resolve(cwd: string, revision: string): string | undefined {
  const run = git(cwd, ["rev-parse", "--verify", "--quiet", revision]);
  const oid = run.stdout.trim();
  return run.status === 0 && OID.test(oid) ? oid : undefined;
}

/** True when `commit` is a single-parent commit: the only shape Mode B walks. */
function isLinear(cwd: string, commit: string): boolean {
  return git(cwd, ["rev-list", "--parents", "--max-count=1", commit]).stdout.trim().split(" ").length === 2;
}

/**
 * The `baseIdx` window of ruling Q4, verbatim: `baseIdx` in 0..N_MAX is WITHIN
 * CAP with `oids.slice(0, baseIdx)` as the window; `-1` beyond N_MAX is
 * `cap_exceeded`; `-1` within N_MAX is `no_match`. The argv asks for N_MAX + 1
 * because 50 candidates plus the anchor is legal.
 */
export function firstParentWindow(oids: readonly string[], baseOid: string): readonly string[] | IntegrationRefusal {
  const baseIdx = oids.indexOf(baseOid);
  if (baseIdx !== -1) return baseIdx <= N_MAX_FIRST_PARENT ? oids.slice(0, baseIdx) : "cap_exceeded";
  return oids.length > N_MAX_FIRST_PARENT ? "cap_exceeded" : "no_match";
}

/**
 * Does `commit` already carry the lane's work? The merge base is the commit the
 * lane branched from, and the two sides are the CANDIDATE and the LANE: when the
 * candidate holds the lane's delta the merge is a no-op returning the candidate's
 * own tree, and when a lane file moved on the merge differs or conflicts.
 *
 * `merge-tree` is the only judge. A tree-equality prefilter looks like a cheap
 * short-circuit and is a false-positive generator: a post-squash edit makes the
 * candidate's tree differ from the lane's, so the commit that should be refused
 * would never be examined.
 */
function carriesLane(cwd: string, laneTree: string, commit: string, base: string): boolean {
  const scratch = scopedTempDir(cwd, "wt-reap-mt");
  const objects = join(scratch, "git-obj");
  const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  try {
    mkdirSync(join(objects, "info"), { recursive: true, mode: 0o700 });
    mkdirSync(join(objects, "pack"), { recursive: true, mode: 0o700 });
    const run = git(cwd, ["merge-tree", "--write-tree", "--merge-base", base, laneTree, `${commit}^{tree}`], {
      ...process.env,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(commonDir, "objects"),
    });
    return run.status === 0 && run.stdout.trim().split("\n")[0] === resolve(cwd, `${commit}^{tree}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Prove that the lane's commit `preOid` is already integrated into the target,
 * where `baseOid` is the commit the lane branched from.
 */
export function proveIntegration(
  cwd: string,
  preOid: string,
  baseOid: string,
  input: IntegrationProofInput = {},
): IntegrationProof {
  const target = resolve(cwd, `${input.revision ?? input.targetMain ?? "main"}^{commit}`);
  const targetMain = resolve(cwd, `${input.targetMain ?? "main"}^{commit}`);
  if (target === undefined || targetMain === undefined || target !== targetMain) return refuse("no_pr_reference");
  const lane = resolve(cwd, `${preOid}^{commit}`);
  const base = resolve(cwd, `${baseOid}^{commit}`);
  // A lane whose pre_oid is its own base carries no work; it is never an integration.
  if (lane === undefined || (base !== undefined && lane === base)) return refuse("no_match");
  // Mode A: the target already carries the lane's own commit.
  if (git(cwd, ["merge-base", "--is-ancestor", lane, target]).status === 0) return eligible("direct");
  const laneTree = resolve(cwd, `${lane}^{tree}`);
  if (laneTree === undefined || base === undefined || !isLinear(cwd, lane)) return refuse("no_match");
  const walk = git(cwd, ["rev-list", "--first-parent", `--max-count=${N_MAX_FIRST_PARENT + 1}`, target]);
  if (walk.status !== 0) return refuse("no_match");
  const window = firstParentWindow(walk.stdout.split("\n").filter((line) => line !== ""), base);
  if (typeof window === "string") return refuse(window);
  // A commit that carries the lane proves the SQUASH happened, not that the target
  // still equals it: a later edit leaves that commit intact while the target moves on.
  // So candidates only narrow the search, and the tip must itself carry the lane.
  const tip = window[0];
  if (tip === undefined) return refuse("no_match");
  const squashPoints = window.filter((c) => isLinear(cwd, c) && carriesLane(cwd, laneTree, c, base));
  if (squashPoints.length > 1) return refuse("ambiguous_match");
  if (squashPoints.length === 0 || !carriesLane(cwd, laneTree, tip, base)) return refuse("no_match");
  return eligible("squash");
}
