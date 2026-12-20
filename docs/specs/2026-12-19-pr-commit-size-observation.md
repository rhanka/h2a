# PR and Commit Size Policy — 4-Week Observation Protocol

**Date:** 2026-12-19
**Decision ref:** `decision:pr-and-commit-size-2026-12` (Track `01MA8RYMPZ4TASR7MYTJ76Y58G`, answered 2026-12-19 22:45)
**Observation window:** 2026-12-20 to 2027-01-16 (review clause: **2027-01-16**)
**Status:** Active immediately (owner directive: deploy and publish immediately, observe 4 weeks)

## 1. Owner Decision

| ID | Choice | Rule & verbatim owner note |
|---|---|---|
| D1 `commit-limit-mode` | `advisory-commit` | 150 added production lines per non-merge commit becomes an **advisory** target (`::warning::`), no longer a blocking CI failure. The G0 merge-commit integrity check (hand-resolved production files) **stays blocking**. The PR cumulative total stays printed, non-blocking. |
| D2 `pr-cumulative-ceiling` | `commits-10-20-per-commit-review` | A PR carries **at least 10 commits, target 20** (keeping RED/GREEN pairs) — this minimum is **advisory, never a blocking rule**: a smaller PR is fine when the lot is genuinely smaller (do not pad commits to reach 10). Owner clarification 2026-12-19 ~23:25 (Track `01MA8TV8TZ36QBDZDQWGSQBCHZ`): « *Pour le harnais - le minimum de 10 commit doit etre indicatif pour une PR* ». The AI reviewer gives a **verdict per commit** plus one on the whole diff. |
| D3 `pilot-protocol` | `shadow-then-pilot` | « *Tu deploies immediatement + 4 semaines d observation clause de revoyure* » — deploy now, observe 4 weeks (2026-12-20 to 2027-01-16), review clause on 2027-01-16. |
| D4 `parked-ci-increments` | `minimal-retarget-fix` | « *Il faut ajouter les directive de fusion pre ci lors que le ci est engorger* » — minimal CI re-run after retarget to `main` (already landed on `origin/main` via C1a/C1b-fallback/r4), plus a harness directive in `packages/h2a/skills/harness/review/SKILL.md` to merge ready, already-reviewed sibling branches before starting CI when CI is congested. |

Owner instruction: « *Tout ca asap dans le harnais a faire deployer immediatement par swarm et test 4 semaines mais quand meme publication immediate* ».

### 1.1. Owner Answers to the 4 Open Questions (2026-12-20)

**Track:** `01MA9QVCM5RHA6STNG7NZ0KA06` (dossier `decision:pr-and-commit-size-2026-12`, options answered 2026-12-20)

| ID | Choice | Rule & rationale |
|---|---|---|
| Q1 `soft-upper-cap-commits` | `soft-cap-30-mech-50` | Advisory upper cap of **30 commits per PR**, raised to **50** for homogeneous mechanical sweeps (renames, imports). **Never blocking.** Keeps bisection and rebases manageable while allowing large mechanical sweeps. |
| Q2 `high-risk-classes-policy` | `risk-isolate-300-advisory-double` | **Trust, security, protocols, and CI/harness-policy** changes go in **dedicated PRs** (do not mix with unrelated wide lots). **300 added production lines advisory** (never a blocking CI gate), **double AI review (two distinct model families)**, and a **human alert** with **executed test evidence** (motivated by arXiv 2612.25697: 83% of plausible security alerts claimed fixed without cited executed tests). |
| Q3 `per-commit-review-details` | `review-pair-cached-plus-integration` | Review each **RED/GREEN pair together** (with direct callers and RED/GREEN test evidence), **cache validations by content digest** (never re-review an unchanged pair), plus **one integration pass over the whole PR on a structured map** checking cross-commit contracts and combined rollback. |
| Q4 `review-clause-metrics` | `metrics-full-balanced` | Track **5 balanced indicators** for the **2027-01-16** review clause: (1) **CI machine time**, (2) **queue and API quota**, (3) **lot lead time**, (4) **reverts within 14 days**, and (5) **per-commit review findings**. |

### 1.2. High-Risk Path Classification (Derived from Repo)

Used by `scripts/pr-size-observation.mjs` (`HIGH_RISK_RULES`) to flag high-risk PRs, check whether they exceed 300 added production lines (advisory), and detect mixing with non-risk production files:

| Class | Repo paths / patterns |
|---|---|
| `trust` | `packages/h2a/src/runtime/trust/**`, `packages/h2a-runtime/src/{*-,}trust{-,.,}*.ts`, `packages/h2a-runtime/src/agy-grant-journal.ts`, `packages/h2a-runtime/src/agy-enforcement-manifest*.ts`, `packages/h2a/src/{confiance,signature,authority,governance-boundary}.ts` |
| `security` | `packages/h2a-runtime/src/{agy-,}auth-*.ts`, `packages/h2a-runtime/src/{cred-*,secrets,secret-scrubber,cage-polic*,agy-cage-*,session-content-policy-proof}.ts`, `packages/h2a/src/runtime/identity/**`, `packages/h2a/src/runtime/mcp-http/oauth/**`, `packages/h2a/skills/harness/security/**`, `scripts/audit-security-debt.mjs` |
| `protocol` | `packages/remote-protocol/**`, `packages/h2a-runtime/src/protocol-*.ts`, `packages/h2a/src/runtime/{mcp,mcp-registry,mcp-http}/**`, `packages/h2a/src/runtime/mcp-central*.ts`, `packages/h2a-runtime/src/central-mcp.ts`, `packages/track/src/mcp/**` |
| `ci-harness-policy` | `.github/workflows/**`, `packages/h2a/{skills,schema,src/vendor}/harness/**`, `packages/h2a/src/policy-precedence.ts`, `packages/h2a-runtime/src/cli-upgrade-policy*.ts`, `scripts/{check-prod-lines.mjs,prod-lines-*.{mjs,json},check-no-python.*,audit-commit-identity.mjs,pr-size-observation.mjs}` |

Note: paths such as `packages/h2a/src/runtime/mcp-http/oauth/*` and `packages/h2a/skills/harness/security/*` match two classes intentionally.

## 2. Baseline (Before 2026-12-19)

Measured in `SOTA.md` across 300 PRs merged 5–18 December 2026 (Toronto time), including 191 post-gate PRs opened after #839 merged on 11 December 2026:

| Metric | All 300 PRs | Post-gate 191 PRs |
|---|---:|---:|
| Added production lines (p50 / p90) | 119 / 167 | 119 / 150 |
| Total changed lines, add + del (p50 / p90) | 341 / 1,051 | 348 / 913 |
| Non-merge commits per PR (p50 / p90) | — | 3 / 7 |
| All commits incl. merges per PR (p50 / p90) | 4 / 11 | 4 / 9 |
| Clustering in 140–150 prod lines | 10 / 100 pre-gate | **60 / 191 (31.4%)**, 16 at exactly 150 |
| PRs under 150 prod lines with >600 total lines | — | 39 / 191 |
| Open-to-merge elapsed time (median) | — | 217 min |
| CI runs (190 matched PRs) | — | 526 runs (149 cancelled), 637 attempts |
| Single-attempt green CI elapsed (127 PRs, 19 jobs) | — | 48.9 min p50 / 102.3 min p90 |
| Summed CI job-minutes (median) | — | 151.7 min (152.9 for P < 50; 151.7 for P ≥ 100) |
| Post-open `fix...` commit proxy (rework) | — | 104 / 191 (33 with ≥2) |
| Retargeted to `main` waiting >1 min | — | 12 / 28 (54m41s on #1148/#1149) |

Queue delay by concurrent PR branches (measured across the 127 clean runs):

| Concurrent PR branches | Runs | Median min to first job | Median min to finish |
|---|---:|---:|---:|
| 1–4 | 72 | 0.4 | 44.2 |
| 5–9 | 46 | 5.1 | 65.4 |
| ≥10 | 9 | 11.0 | 82.3 |

On 2026-12-19 (~19:00), ~46 CI runs were observed queued simultaneously (dossier `facts-since-dec18`).

Historical `source-gap` items (not available in the baseline): AI review round counts, escaped defect counts by PR size, and formal merge authorization records on #1050/#1112/#1127.

## 3. Observation Protocol (2026-12-20 to 2027-01-16)

1. Run `node scripts/pr-size-observation.mjs --since 2026-12-20 --until 2027-01-16` weekly (and at close on 2027-01-16) to record the **5 review-clause indicators** (Q4 `metrics-full-balanced`) plus Q1/Q2 policy signals per merged PR:
   - **CI machine time:** elapsed minutes summed per PR from the existing paginated `ci.yml` runs scan (`run_started_at`/`created_at` to `updated_at`, 0 extra API calls). Note: summed per-job minutes require per-run `/jobs` calls and are intentionally not fetched in the default scan to protect API quota (pass `ciJobMinutes` in fixtures when pre-collected).
   - **Queue and API quota:** one-shot REST snapshot (`queued`, `in_progress`, `rate_limit.core`, `rate_limit.graphql` — 3 calls total, **never polled in a loop**; skip with `--skip-snapshot` or `--skip-ci`).
   - **Lot lead time:** elapsed minutes from PR open to merge (single-PR proxy for lot start to last merge; p50 and p90 reported).
   - **Reverts within 14 days:** local `git log` scan matching `This reverts commit <sha>` against the PR merge commit SHA or `Revert "<PR title>"` within 14 days of `mergedAt` (0 extra API calls; distinct from in-PR revert headlines; skip with `--skip-git-reverts`).
   - **Per-commit review findings:** read from Track / local review dossiers via `--findings <json>` (`{ source, totalFindings, pairsReviewed }`). Explicitly reported as `source-gap` when omitted because GitHub PR reviews are not the repository's primary AI review channel (`0/300` GitHub reviews in the baseline; `reviews.totalCount` is still logged separately as a partial signal).
   - **Policy signals (Q1/Q2):** non-merge commit count with advisory flags (`>30`, `>50`), production lines added (local `scripts/check-prod-lines.mjs` rules via `readInventory`, or flagged fallback to GitHub `additions`), and high-risk path detection (`HIGH_RISK_RULES` in Section 1.2: `highRisk`, `>300` advisory, `mixedWithNonRisk`).
2. Rate-limit hygiene: the script uses Node built-ins only, batched GraphQL queries (`30` PRs per request), one paginated REST scan of `ci.yml` runs, and one 3-call queue/quota snapshot rather than per-PR REST polling. Avoid running it in tight loops.
3. Track serious defects and AI review rounds separately in Track (exportable to `--findings <json>`).

## 4. Review Criteria (2027-01-16 Review Clause)

Adapted from `SOTA.md` ("Migration and decision rule"). Keep or expand the 10–20 commit, advisory-150 policy only if **all** hold compared with the baseline:

- **Median lot time** (lot start to last merge) improves by **≥15%** (baseline proxy: 217 min median PR open-to-merge).
- **CI job-minutes per delivered lot** decrease (baseline: 151.7 median job-minutes per PR run, ~3 non-merge commits per PR).
- **p90 delivery time** stays level or improves.
- **Rework** stays level or improves (baseline proxy: 104/191 PRs with a post-open `fix...` commit).
- **Reverts** stay level or improve.
- **14-day escaped defects per lot** stay level or improve.

**Stop / rollback triggers:**
- Pause immediately on any serious escaped defect.
- Revert `scripts/check-prod-lines.mjs` to blocking 150 per commit if quality or delivery criteria deteriorate.
- Extend the observation window if escaped-defect volume is too sparse on 2027-01-16 to draw a conclusion.
