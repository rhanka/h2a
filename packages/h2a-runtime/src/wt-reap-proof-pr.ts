/**
 * Lot 2a — H-WT-REAP, increment 2b: PR BINDING and the closed refusal vocabulary.
 *
 * Increment 2a (`wt-reap-proof.ts`) stays the pure judge: direct ancestry and
 * the bounded first-parent walk with `merge-tree` tree equivalence, under the
 * inclusive `N_max = 50` of ruling Q4. This module never re-implements that
 * walk. It adds the caller-facing half on top: a recorded PR reference must
 * bind to the lane before any ancestry result may be read as integrated, so
 * an ancestry-only pass can never silently stand in for a PR-bound proof.
 *
 * Binding is fail-closed and needs no network: the recorded reference (a PR
 * number, `#<number>`, a `refs/pull/<n>/head` ref, a branch or a commit id)
 * must resolve in the repository to a commit. When that commit is the lane
 * tip (`preOid`), the proof delegates to 2a unchanged. When it is a strict
 * ancestor of the lane tip, the lane gained work after the recorded PR head:
 * if the PR head itself integrated, the extra work is `post_squash_edit`,
 * and the lane still refuses. A reference resolving anywhere else binds
 * nothing and refuses as `no_pr_reference`.
 *
 * Like 2a, this module only ever returns a verdict — no rename, no ref, no
 * removal, no ledger row — so the reap stays OFF and nothing destructive is
 * reachable from here. Every git call below is read-only.
 */
import { spawnSync } from "node:child_process";
import { proveIntegration, type IntegrationProof } from "./wt-reap-proof.js";

/**
 * The closed caller-facing refusal vocabulary. The first four members pass
 * through from the 2a judge 1:1; `post_squash_edit` is the refinement only
 * PR binding can see: the recorded PR head integrated, then the lane moved.
 */
export type PrBoundRefusal =
  | "no_pr_reference"
  | "cap_exceeded"
  | "no_match"
  | "ambiguous_match"
  | "post_squash_edit";

/** Every member of `PrBoundRefusal`, in vocabulary order, for exhaustive checks. */
export const PR_BOUND_REFUSALS: readonly PrBoundRefusal[] = [
  "no_pr_reference",
  "cap_exceeded",
  "no_match",
  "ambiguous_match",
  "post_squash_edit",
];

/** What the PR-bound proof concluded; `eligible` authorizes nothing on its own. */
export type PrBoundProof =
  | Readonly<{ verdict: "eligible"; manual: false; mode: "direct" | "squash"; detail: "target_main_contains_pre_oid" }>
  | Readonly<{ verdict: "manual_review_required"; manual: true; reason: PrBoundRefusal }>;

export type PrBoundInput = Readonly<{
  /** Branch the lane claimed integration into (default `main`), as in 2a. */
  targetMain?: string;
  /**
   * The recorded PR reference: `<number>`, `#<number>`, `refs/pull/<n>/head`,
   * a branch name or a commit id. Absent, empty or unresolvable binds nothing.
   */
  prReference?: string | null | undefined;
}>;

const OID = /^[0-9a-f]{40,64}$/;

/** A refusal is always manual: the conductor decides, never this module. */
const refuse = (reason: PrBoundRefusal): PrBoundProof =>
  ({ verdict: "manual_review_required", manual: true, reason });

/** Run one read-only git command in `cwd`. */
function git(cwd: string, args: readonly string[]) {
  const run = spawnSync("git", [...args], { cwd, encoding: "utf8", env: process.env });
  return { status: run.status, stdout: run.stdout ?? "" };
}

/** Resolve a revision to a commit id, or undefined when git cannot. */
function resolveCommit(cwd: string, revision: string): string | undefined {
  if (revision.includes("\0")) return undefined;
  const run = git(cwd, ["rev-parse", "--verify", "--quiet", revision]);
  const oid = run.stdout.trim();
  return run.status === 0 && OID.test(oid) ? oid : undefined;
}

/**
 * Resolve a recorded PR reference to the commit it binds. A bare or
 * `#`-prefixed number names `refs/pull/<number>/head`; anything else is
 * resolved as recorded. Leading-dash and whitespace forms are refused
 * before git ever sees them, so a reference can never become an option.
 */
export function resolvePrReference(
  cwd: string,
  prReference: string | null | undefined,
): string | undefined {
  if (prReference === null || prReference === undefined) return undefined;
  const trimmed = prReference.trim();
  if (trimmed === "") return undefined;
  const digits = /^#?(\d+)$/.exec(trimmed)?.[1];
  const candidate = digits === undefined ? trimmed : `refs/pull/${digits.replace(/^0+(?=\d)/, "")}/head`;
  if (candidate.startsWith("-") || /\s/.test(candidate)) return undefined;
  return resolveCommit(cwd, `${candidate}^{commit}`);
}

/** True when `ancestor` is an ancestor of `descendant` (both resolved oids). */
function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).status === 0;
}

/** A 2a verdict read in the caller vocabulary: eligible passes, reasons map 1:1. */
function mapProof(proof: IntegrationProof): PrBoundProof {
  return proof.verdict === "eligible" ? proof : refuse(proof.reason);
}

/**
 * Prove integration PR-bound: `preOid` is the lane tip under judgement,
 * `baseOid` the commit it branched from, `prReference` the PR recorded for
 * that lane. The ancestry walk itself is 2a's, delegated unchanged.
 */
export function proveIntegrationPrBound(
  cwd: string,
  preOid: string,
  baseOid: string,
  input: PrBoundInput = {},
): PrBoundProof {
  const prHead = resolvePrReference(cwd, input.prReference);
  if (prHead === undefined) return refuse("no_pr_reference");
  const lane = resolveCommit(cwd, `${preOid}^{commit}`);
  if (lane === undefined) return refuse("no_match");
  const target = input.targetMain === undefined ? {} : { targetMain: input.targetMain };
  if (prHead === lane) return mapProof(proveIntegration(cwd, preOid, baseOid, target));
  if (isAncestor(cwd, prHead, lane)) {
    const atPrHead = proveIntegration(cwd, prHead, baseOid, target);
    return atPrHead.verdict === "eligible" ? refuse("post_squash_edit") : mapProof(atPrHead);
  }
  return refuse("no_pr_reference");
}
