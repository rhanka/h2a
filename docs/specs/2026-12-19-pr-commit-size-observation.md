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

1. Run `node scripts/pr-size-observation.mjs --since 2026-12-20 --until 2027-01-16` weekly (and at close on 2027-01-16) to record per merged PR:
   - non-merge commit count (and total commits),
   - production lines added (computed locally via `scripts/check-prod-lines.mjs` rules when SHAs are present, or clearly flagged fallback to GitHub `additions` when unavailable),
   - elapsed time from open to merge (minutes),
   - CI workflow runs count (`ci.yml`),
   - revert indicator (title/commit headline match).
2. Rate-limit hygiene: the script uses batched GraphQL queries (`30` PRs per request) plus a single paginated REST scan of `ci.yml` runs rather than per-PR REST polling. Avoid running it in tight loops.
3. Track serious defects and AI review rounds separately in Track because GitHub PR reviews are not the repository's primary AI review channel (`0/300` GitHub reviews in the baseline).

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
