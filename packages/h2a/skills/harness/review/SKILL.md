---
name: review
description: Use when completing a feature, a design step, or before merging — runs one independent review by a model other than the author's (a max model for a design), instead of a rubber-stamp self-check; a second leg only on explicit request.
---

# harness/review

Native sentropic code/design review: **one independent review leg** by default, never the author, on a
model other than the author's. Open it with `harness review "<target>"` (records a WorkEvent). A second
leg is never required by default; open one only when it is explicitly requested, with
`harness review "<target>" --consensus [--peers <n>]`.

## The rule (owner, 2026-11-28)

1. **One independent review is enough**, for code and for design alike.
2. **The author is never its own reviewer.**
3. **The reviewer runs on another model than the author.**
4. **A design target needs a max-model reviewer.** A design is a spec, a framing/cadrage, or a decision
   dossier. Its reviewer is the most capable model reachable now, at its profile's maximum effort, and
   different from the author's model. Example: work written by Fable 5.2 (`claude-fable-5-2`) is reviewed
   by Carbon (`gemini-4-carbon`) or Astra 6.2 (`gpt-6.2-astra`). Rank candidates with the `model-eval`
   skill (role `review`, author model given); never freeze a ranking here.
5. **A second leg only when someone explicitly asks for it** — the owner, a named security review, or a
   policy that names its own legs. Record who asked as `second-leg-requested-by`. Without such a request,
   a second leg is never a precondition for `completed` or for a merge.

## Author-complementary selection

Before selecting a reviewer, create a repo-local Markdown review dossier tied to the target's exact
commit/path and, for a working-tree target, the SHA-256 of the bytes from
`git diff HEAD --no-ext-diff`. It MUST record the author's `host`, exact `model`, and `effort`, and the
`target-kind`. Host means `claude`, `codex`, `agy` or `vibe`, the reviewer-capable profiles the launch
operation actually accepts. **Unknown author means no acceptable review:** write
`status: selection-failed` and `observed-failure` to that dossier, then stop; never infer missing
metadata from the current CLI.

```yaml
review-author:
  host: codex
  model: <exact-model-id>
  effort: <low|medium|high|xhigh|max>
target-kind: code|design
target-ref: <commit/path>
target-diff-sha256: <required for a working-tree target>
second-leg-requested-by: <who asked; omit when no second leg was requested>
```

Build candidates as `(profile, model, effort, lens)` from the currently reachable h2a/llm-mesh set. Resolve
model ids through the `h2a-run` skill/live mesh; never freeze a routing table here. Mechanically keep a
candidate only when:

```
candidate.profile != author.host && candidate.model != author.model
```

Deduplicate surviving `(profile, model)` pairs and pick **one** leg. For a code target, any eligible
candidate will do. For a design target, pick the most capable eligible candidate and launch it at its
profile's maximum effort (`xhigh` for Claude, `max` for Codex models that accept it, `high` for AGY).
Complementarity is on the **host**, not only the model: a Claude author gets a Codex- or AGY-hosted leg; a
Codex author gets a Claude- or AGY-hosted leg. If no eligible leg remains — or, for a design, no candidate
can run at its maximum effort — write `status: selection-failed` and `observed-failure` to the dossier.
When a second leg was explicitly requested, add a second eligible leg on yet another model; if none
remains, that is `selection-failed` too.

## Dispatch through h2a

Give the leg the target plus an adversarial lens. For a code target, also give it the change-risk table
(`harness/test`), computed once at `target-ref`: it is shared evidence, not a lens, and a leg does not
recompute it. With two legs, keep them blind to each other and give each the same target and table plus a
distinct lens. Launch only through the
installed h2a MCP server's `h2a_run` tool — that is how a skill user reaches the `h2a run` operation.
The packaged Claude Code hook also refuses direct `h2a` CLI calls from Bash.

The MCP call requires `profile: "claude"|"codex"|"agy"|"vibe"`, a unique `name`, `prompt`, `background: true`, and an
absolute existing directory `workspace` that realpaths inside the MCP startup root and outside the OS temp
directory. It optionally accepts `model`, `effort: low|medium|high|xhigh|max`, `gateway: auto|required|off`,
`headless`, and `h2aSidecar`; `required` is Claude-only, so Codex, AGY and Vibe use `auto|off`.
`max` is for Codex models that accept it; AGY accepts `low|medium|high` only (`high` is its maximum, and
`gemini-4-carbon` refuses `max`).
A vibe leg is always direct (its own plan-billed Mistral credential), is interactive/background only
(`headless` is rejected — `vibe -p` takes the prompt as argv), and does not carry `model`/`effort` on the
launch argv (they are vibe config concerns: `VIBE_ACTIVE_MODEL`, `/thinking`), so a vibe candidate records
the model id resolved through the live mesh catalog and never attests an enforced effort. A vibe leg
therefore cannot be the max-model leg of a design review.
Use no other profile or field. Never embed an endpoint or credential: h2a and the llm-mesh own accounts,
reachability, routing, and fallback.

The selector compares the exact **declared/requested** model ids. Today's launch receipt does not attest
the effective post-routing model or effort, so it cannot expose an unreported fallback. Never describe the
request, receipt, or reviewer's self-report as proof of effective identity.

## One readable artefact per leg

Create a readable Markdown stub at a unique repo-local path before dispatch and put that exact path in the
prompt. Use a machine-readable header:

```yaml
status: dispatched|completed|failed
reviewer-host: claude|codex|agy|vibe
reviewer-model: <declared/requested-model-id>
reviewer-effort: <low|medium|high|xhigh|max>
target-ref: <commit/path>
target-diff-sha256: <required for a working-tree target>
lens: <assigned-adversarial-lens>
observed-failure: <required when failed>
```

A completed leg adds readable reasoning, findings, and a verdict. A failed leg has no verdict. A launch
result proves only that a session started; a table saying `GO` is not a leg artefact.

Launch rejection, agent error, timeout, missing/unreadable file, or mismatch among selected/requested/
declared metadata is the leg's `FAILED` result. The coordinator writes the observed failure to the stub;
never report the verdict the tool would have produced and never hide a failed leg behind an unrecorded
retry.

## Review protocol

1. Dispatch one eligible independent leg on the diff/design — two, blind to each other, only when a
   second leg was explicitly requested.
2. Ask the leg to cover every way a finding can fail: correctness · security · performance ·
   does-it-actually-reproduce. With two legs, split these lenses between them.
3. Refute by default. A finding survives only if it reproduces and withstands the author's evidence. With
   two legs, a kill needs both; preserve disagreements, do not average.
4. Act only on completed leg artefacts. Classify each finding accept / reject / defer with a one-line
   rationale.
5. Write the aggregate result to the review dossier with links to every leg, using:

   ```yaml
   status: completed|incomplete|selection-failed
   legs:
     - path: <repo-local-leg-path>
       status: completed|failed
   verdict: <required only when status is completed; omit otherwise>
   observed-failure: <required when status is incomplete or selection-failed; omit otherwise>
   ```

   `completed` requires one eligible completed leg — two only when a second leg was explicitly
   requested — and no failed dispatched leg. Any dispatched leg that fails makes the dossier
   `incomplete`; selection failure and incomplete review have no verdict.

   For a code target, the dossier also carries the change-risk counter, next to the aggregate result:

   ```yaml
   change-risk:
     pr: <pull request or branch; the tally keeps the last round of each PR>
     touched: <units in the table>
     alerts: <units that trip the ratchet: added or made more complex, and over 30>
     not-relevant: <alerts the review judges not relevant (with two legs: both legs)>
     na: <touched units without coverage>
   ```

## Receiving review (technical rigor, not performative agreement)

Before implementing a suggestion, verify it. If feedback is unclear or technically questionable, push back
with evidence rather than complying blindly. Apply what's correct; refute what's wrong; ask when genuinely
ambiguous.
See **Reversible and irreversible decisions** in `harness/using-harness` (`using-harness/SKILL.md`) for handling reversible vs. irreversible choices.

## Severity & gate

Findings that gate a lot escalate to a `VerificationRun` (`harness verify --category static`). Narrative
findings stay a `WorkEvent`. Blocking findings must be resolved before merge; non-blocking are logged in
`BRANCH.md` `## Feedback Loop` with owner + status.

Change risk (`harness/test`) is reported with its table and its counter; it does not block a merge by
itself. One case blocks today: a score brought down by tests that assert nothing. For a `switch`, judge
before asking for a split: delegating cases are not counted, and a function still over 30 because its
cases hold logic may read better left whole — say which, and why. An alert the review finds not relevant
(with two legs: both legs) is counted as `not-relevant`.

## Enforcement boundary

**Structural > test > spec line > habit.** The MCP schema and Claude Code Bash guard are structural for
launch shape only. The `harness review` recorder only stores the peer count it was given (one by
default, two with `--consensus`). This skill states the metadata, selector, artefact, and failure
contract (spec line), but an agent still applies the predicate, trusts declared identities, and checks
outputs (habit). No code in this design enforces author exclusion, the max-model rule, or attests the
effective model; do not present any of them as structural or test-backed.

The change-risk number comes from a script and its tests; what a reviewer does with it is habit.
