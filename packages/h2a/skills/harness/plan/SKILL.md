---
name: plan
description: Use when you have a spec/decisions and need an executable plan — writes a lot-based BRANCH.md from the template and completes with track for realization state.
---

# harness/plan

Native sentropic planning. Turns an EVOL spec's decisions into an executable, scoped `BRANCH.md`. Open it
with `harness plan "<spec>" [--lots <n>]` (records a WorkEvent; harness writes BRANCH.md, then
`track branch import` indexes it).

## Write BRANCH.md from the template

Use `plan/BRANCH_TEMPLATE.md` strictly — checkboxes only, no prose, no `###`. First iteration must be
detailed:

- **Objective** + **Scope / Guardrails**.
- **Branch Scope Boundaries**: `Allowed` / `Forbidden` / `Conditional` paths (default forbidden: `Makefile`,
  `docker-compose*.yml`, `.cursor/rules/**`). Exceptions via `BRxx-EXn` (reason + impact + rollback).
- **Lot-based plan**: each lot is one logical change with a file-level test list and a lot gate. When a
  lot touches a function whose complexity is already over 30 (`harness/test`, Change risk), its test
  list starts with the tests that pin that function's current behaviour, and a split of that function
  is a lot of its own.
- **Feedback Loop** for blockers/decisions.

## Lots & commit discipline

- One PR per lot of **at least 10 commits, target 20** — this minimum is **advisory, never a blocking
  rule**: a smaller PR is fine when the lot is genuinely smaller (do not pad commits to reach 10). (Owner
  decision `decision:pr-and-commit-size-2026-12`, 2026-12-19, Track `01MA8RYMPZ4TASR7MYTJ76Y58G`; 4-week
  observation from 2026-12-20 with review clause on **2027-01-16**; owner clarification 2026-12-19 ~23:25,
  Track `01MA8TV8TZ36QBDZDQWGSQBCHZ`: « Pour le harnais - le minimum de 10 commit doit etre indicatif pour
  une PR »).
- **Advisory upper cap on commits per PR** (`soft-upper-cap-commits`, owner decision 2026-12-20, Track
  `01MA9QVCM5RHA6STNG7NZ0KA06`): **30 commits per PR** (or **50 commits** for homogeneous mechanical sweeps
  such as renames and imports). **Never blocking** — keeps bisection and rebases manageable while allowing
  large mechanical sweeps.
- **High-risk classes go in dedicated PRs** (`high-risk-classes-policy`, owner decision 2026-12-20, Track
  `01MA9QVCM5RHA6STNG7NZ0KA06`): isolate **trust, security, protocols, and CI/harness-policy** changes from
  wide behavioral lots into dedicated PRs. Target **300 added production lines advisory** (never a blocking
  CI gate), with **double AI review (two distinct model families)** and a **human alert** including
  **executed test evidence**. Canonical repo-derived path list: `docs/specs/2026-12-19-pr-commit-size-observation.md`
  (mirrored in `scripts/pr-size-observation.mjs`).
- One logical change per commit, keeping **RED/GREEN pairs**; max ~10–15 files as a scope prompt, and
  **~150 production lines per commit is an advisory target** (non-blocking `::warning::`, not a hard failure).
  The merge-commit integrity check (no hand-resolved production files) stays blocking.
- When CI is congested, merge ready, already-reviewed sibling branches into one PR before starting CI
  (see **Pre-CI merge when CI is congested** in `harness/review`).
- Selective staging (`git add <files>` — never `git add .`); commit via `make commit MSG="type: …"`.
- Update `BRANCH.md` checkboxes WITHIN each commit.
- Multi-need work → multi-branch with a root `PLAN.md` (waves ≤4 orthogonal branches).

## Completes with track

harness OWNS the BRANCH.md (the master plan artifact) and EMITS `WorkEvent`s; **track** ingests them and
owns the realization state — Items, links, Decisions, acceptance, and the AWAITED / DROPPED / DONE / TO-DO
projections. Don't duplicate status in BRANCH.md prose — let track project it. Execute lots in order
autonomously; only interrupt for a real fork or blocker.
See **Reversible and irreversible decisions** in `harness/using-harness` (`using-harness/SKILL.md`) for handling reversible vs. irreversible choices.
