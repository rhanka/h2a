---
name: brainstorm
description: Use before any creative/design work (a feature, a package, an evolution) — explores intent and design via the spec-ladder with an independent max-model adversarial review BEFORE implementation.
---

# harness/brainstorm

Native sentropic ideation. Stronger than a single-pass brainstorm: it climbs the **spec-ladder** and
gates each design step with **one independent adversarial review by a max model** and **batched** owner
decisions.

Open the act: `harness brainstorm "<topic>" [--peers <n>] [--ladder study|vol|evol]` (records a WorkEvent).

## The spec-ladder

Pick the rung that matches the uncertainty, write the artifact under `spec/`:

- **STUDY** (`SPEC_STUDY_<TOPIC>.md`) — open question, options, trade-offs. No commitment yet.
- **VOL** (volition) — the chosen direction + rationale, still reversible.
- **EVOL** (`SPEC_EVOL_<TOPIC>.md`) — the committed design with numbered decisions (D1…Dn) ready to plan.

Don't skip rungs for a genuinely open problem; don't over-ceremony a reversible one.

## Max-model adversarial review (the differentiator)

Before presenting decisions, get **one independent adversarial review by a max model**: the most capable
model reachable now, at its profile's maximum effort, on another model than the author's, and never the
author itself (e.g. a design written by Fable 5.2 is reviewed by Carbon or Astra 6.2). Ask it to cover
correctness, risk and user value. A second review is added only when someone explicitly asks for it (the
owner, a named security review); then reconcile divergences explicitly. Selection, dispatch and the
dossier follow `harness/review`. Reversible calls: decide solo. Blocking / irreversible calls: escalate.

## Batched decisions

Present owner decisions as a **clean full dossier (never a delta)**, THEN ask in **lots of ≤4** questions.
Each question carries its own context inline (source + stakes + consequence) — an id like "D5" alone
carries no meaning. Once answered, treat all answers final; do re-examination in prose, don't re-poll.
See **Reversible and irreversible decisions** in `harness/using-harness` (`using-harness/SKILL.md`) for handling reversible vs. irreversible choices.

## Done

A ladder artifact exists, peers reconciled, decisions captured. Hand off to `harness/plan` to turn the
EVOL decisions into BRANCH.md lots.
