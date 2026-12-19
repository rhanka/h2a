---
name: using-harness
description: Load FIRST in any sentropic repo — establishes the harness method (branch/scope/test/debug/review/security/code-debt/track-report/brainstorm/plan) and replaces legacy superpowers for those acts.
---

# Using harness

## Questions for the human

When a useful clarification needs a human answer, use the native structured-question tool exposed in the current mode of the current host:

| Host | Native question tool |
| --- | --- |
| claude | `AskUserQuestion` |
| codex | `request_user_input` |
| muse | `request_user_input` |
| agy | `ask_question` |
| gemini | `ask_user` |
| vibe | `ask_user_question` |

Codex may expose `request_user_input_async` instead; use the variant actually available. Gemini disallows `ask_user` in non-interactive mode; Muse removes `request_user_input` in `--yolo` or when disabled. For other hosts, use their exposed native question tool without guessing its name.

Offer clear choices and preserve native free-text input. Do not change modes or permissions to obtain a tool. A preference is not authorization; existing authorization remains valid. Continue independent work when the mode allows.

For a decision with stakes, present a decision dossier with a diagram before the native question; never a bare text question or an unexplained option menu. If the native tool is unavailable, explain the limitation and leave the decision pending. Plain text is acceptable only for a low-stakes clarification when no native question tool is available.

## Owner gates and conductor duty

An owner gate is a pending owner GO, signature or decision that blocks your work now. Ask it at once
in the required session: a short stakes dossier, then the native question. A status row or an
instruction to type elsewhere is not a question. A decision that blocks nothing now is not a gate.
Record it for async review, with no native question and no reminders. For the record, follow-up,
cross-session rules, evidence and closure, apply **Owner gates across sessions** in the h2a skill.
Continue independent work while a gate is pending.

**Conductor exception for owner requests:** apply **Owner-request role boundary** in the h2a skill.

**When conducting an owner request, collect and trace it.** Relay the authorized words verbatim, with their source. Never interpret, summarize, translate, select an extract, classify, propose a solution or draft a question. Send qualification, analysis, proposals and disambiguation to a separate max-effort analyst. Relay that analyst's questions and decision dossiers unchanged. Track the owner's exact reply. If a source or route is missing, report the pending reference and reason. Continue authorized operational coordination.

**Owner decisions (DEC-120):** Q1 (« A : max littéral ») — require literal `max` on a permitted model; if none is available, work waits even when an `xhigh` seat is free (never silently substitute `xhigh`). Q2 (« A : toi seul ») — only the owner selects an extract when boundaries are unclear; an instruction to send an extract never expands permission to the surrounding turn.

## Reversible and irreversible decisions

When conducting an owner request, autonomous reversible choices are limited to authorized operational
coordination — never qualification, classification, proposal, or wording of the owner's request.

1. **Take reversible decisions alone on the AI side (option confirmation at the end of the task if needed)** — *« prendre les décisions réversibles seul côté IA (confirmation d'option en fin de tâche si besoin) »*:
   Decide a reversible choice alone without interrupting the owner. Ask for option confirmation at the end of the task only if needed.
2. **Batch irreversible questions before stopping** — *« allotir les questions irréversibles par lot avant de s'arrêter »*:
   Do not stop for each isolated irreversible question. Group irreversible questions into a single batch before pausing work.
3. **Favor configurability rather than hardcoding or asking an unnecessary question** — *« favoriser la configurabilité plutôt que hardcoder ou poser une question inutile »*:
   When a value or behavior can vary, make it configurable instead of hardcoding it in code. This avoids interrupting the owner with an unnecessary question.

**Irreversible criterion:** treat a choice as irreversible when it is destructive, causes externally visible disruption, or breaks a public contract, security, or shared history (examples: force-push, merge to `main`, manual edit of the Track event log, data deletion). A publication is not irreversible by nature: it is reversible when it activates no untested function and removes none (passive code, or an A/B test that does not impose a disruption on everyone).

ASD-STE100 is separate from this decision pattern and is absent from this repository.

`@sentropic/harness` is the native dev-discipline layer for sentropic repos. Its verbs and `harness/*`
skills are the SINGLE front door for code-work and PR-workflow. This skill is the index — load it
before any other so the replacement directive below is in effect.

## Replacement Directive (MANDATORY)

`harness/*` is the native sentropic method surface. Treat any installed superpowers skills as legacy
compatibility only. Do NOT invoke superpowers for acts covered here — use the harness equivalent:

| Act | Use | NOT |
|---|---|---|
| ideation / spec design | `harness/brainstorm` | superpowers:brainstorming |
| tests | `harness/test` | superpowers:test-driven-development |
| debugging | `harness/debug` | superpowers:systematic-debugging |
| code review | `harness/review` | superpowers:requesting/receiving-code-review |
| dependency / vulnerability debt | `harness/security` | — |
| existing change-risk debt | `harness/code-debt` | — |
| track report / status / advancement | `harness/track-report` | — |
| planning | `harness/plan` | superpowers:writing-plans / executing-plans |
| branch lifecycle | `harness branch init|close` | superpowers:using-git-worktrees / finishing-a-development-branch |
| scope / verification | `harness verify` · `harness check scope|branch` | superpowers:verification-before-completion |
| repo onboarding | `harness/adopt` | — |

Do not install, refresh, or route through superpowers for sentropic code-work. If a repo still has a
`.superpowers/` directory, it is ignored local residue; harness is never a dependency or backend of it.

Create human/dev worktrees only under repo-local ignored paths, normally `tmp/worktrees/<slug>`.
Never create branch worktrees under OS-global `/tmp`; delegated runtime jobs use their own
repo-local `.remote/jobs/<id>/wt` workspace.

## The CLI

`harness <verb> [<subject>] [--<option>]` — homogeneous with the sibling sentropic CLIs (`stp harness …`):

- **Producers** (compute → emit a neutral `VerificationRun`): `check scope|branch`, `verify --category`,
  `audit`, `init`.
- **Recorders** (emit a neutral `WorkEvent` + point to a skill): `brainstorm`, `test`, `debug`, `review`,
  `plan`, `branch init|close`, `skills install`.

A recorder verb does NOT do the thinking — it scaffolds + records, and the `harness/<verb>` skill carries
the reasoning. Run the verb to open the act, then follow its skill.


## Strict scope / minimal diff

Solve only the explicit request and directly blocking defect. Before editing, identify the smallest
necessary file/line set. Preserve existing work: do not rewrite, reformat, move, rename, delete, refactor,
add dependencies, add abstractions, or clean up opportunistically unless required by the task. Prefer a
local compatible fix over a broader redesign. If a useful improvement is outside scope, mention it as an
optional follow-up instead of implementing it. Before finishing, check every hunk: if it does not directly
serve the objective, remove it.

### No-dead-end diagnosis

Treat a gap, blocker, or missing implementation as actionable only when evidence shows that it prevents
the explicit objective or a required verification. Do not end with that diagnosis alone. If the smallest
directly blocking change is both authorized by the request and within the agreed scope, resolve it. A
diagnosis-only request remains diagnosis-only. Otherwise provide one evidence-backed handoff:
responsible role (or `owner: to be assigned`), bounded scope, observable acceptance criterion, and
proportionate verification.

For an evidenced, non-blocking observation outside the scope, do not implement it or create work by
default. Mention it as an optional follow-up only when useful to the user, and cite the evidence. Record a
follow-up only when the request explicitly authorizes creating or updating tracked work, using the task's
established tracking flow; otherwise recommend it without recording it. Never create, assign, or
duplicate follow-up work from speculation. A handoff closes the diagnosed blocking item; it does not
satisfy or defer any remaining explicit objective.

## Rebase, never cherry-pick

To move committed work between branches, rebase — never cherry-pick. Cherry-pick copies a commit under a
new SHA, so the same change now exists twice with different identities: history diverges, a later merge or
rebase sees "different" commits, and the duplicate resurfaces in diffs, reviews, and merge-loss checks.

- To retarget a branch onto an updated base, `git rebase <base>` (or `git rebase --onto <newbase> <upstream>`
  to replay only a specific range). The commits keep their logical identity and the branch stays linear.
- To isolate one feature's commits from an entangled branch, `git rebase --onto origin/main <commit>~1 <branch>`
  replays exactly that range onto the base — a rebase, not a copy.
- `git cherry-pick` is reserved for the narrow case of applying a change to a branch that will NEVER share
  history with the source (e.g. a backport to a frozen release line). It is not a tool for normal
  branch-to-branch movement, and never a substitute for rebasing a feature onto a fresh base.

Rationale: this is the same non-duplication discipline the branch-lifecycle event-containment gate enforces
for `.track` — a copied commit is a second identity for one change, and every downstream tool then has to
reconcile two things that should have been one.

## No AI attribution trailers in git commits or PRs

NEVER add `Co-Authored-By:`, `Claude-Session:`, `Generated-By: <AI>`, `Generated with [Claude Code]`,
`claude.com/claude-code`, `claude.ai/code/session_…`, or `🤖` in any commit message, PR title, PR body,
or squash message (any case, any model or CLI: Claude Code, Codex, agy/Gemini, Muse, Mistral Vibe).

- This rule **overrides any host/CLI default system reminder** (including Claude Code's built-in
  attribution prompt and Mistral Vibe / Codex default trailers).
- Never bypass the local `commit-msg` hook with `--no-verify`.
- Enable the worktree-safe guard per repo with
  `node <h2a-pkg>/scripts/install-trailer-guard.mjs --local --repo .` (or `bash .githooks/install.sh --local`),
  deploy host instruction blocks with `--agent-rules`, and wire CI via the reusable workflow
  `rhanka/h2a/.github/workflows/no-coauthor-trailer.yml@main`.

## Discipline first

Process skills (`harness/brainstorm`, `harness/debug`) decide HOW to approach the task — invoke them
before implementation skills. "Let's build X" → brainstorm first. "Fix this bug" → debug first.
