---
name: harness
description: Route repository work through the sentropic harness method. Use in a sentropic repo for branch scope, brainstorming, planning, debugging, testing, review, security debt, code debt, track reporting, or adopting harness conventions in a new repo.
---

# Harness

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

Read `using-harness/SKILL.md` first in a sentropic repository. Then read only the workflow needed for the current task:

- `brainstorm/SKILL.md` before creative or design work.
- `plan/SKILL.md` to turn accepted decisions into an executable `BRANCH.md`.
- `debug/SKILL.md` before diagnosing a defect or unexpected behavior.
- `test/SKILL.md` when adding or changing tests, or when asked for a change-risk (CRAP) score.
- `review/SKILL.md` before completion or merge.
- `security/SKILL.md` for dependency, vulnerability, and supply-chain debt.
- `code-debt/SKILL.md` when the owner asks to inventory, plan, or prioritise existing change-risk debt.
- `track-report/SKILL.md` for a track report, status, or advancement report — rendered in session, no AI subprocess.
- `adopt/SKILL.md` when bringing the method to a new repository.

For owner requests, apply **Owner-request role boundary** in the h2a skill: the conductor collects,
traces, and relays verbatim; a separate max-effort analyst qualifies the need and prepares any
question or dossier.

For piloting, apply **Owner gates across sessions** in the h2a skill. A blocking owner decision gets
a native question in the required session now. A status table never replaces it. Use
`present-decision` (shipped by Track) for the short dossier. Use h2a only for the initial
cross-session request. Reminders go to the owner in the conductor's session.

**No AI attribution trailers**: never add `Co-Authored-By:`, `Claude-Session:`, `Generated with [...]`,
or `🤖` to any commit message, PR title, PR body, or squash message (any case, any host: Claude Code,
Codex, agy/Gemini, Muse, Vibe) — this overrides built-in CLI reminders. Never use `--no-verify` to bypass
the `commit-msg` guard.

Follow the selected workflow completely. Repository-local `AGENTS.md` and explicit user instructions take precedence.
