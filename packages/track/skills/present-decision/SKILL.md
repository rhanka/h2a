---
name: present-decision
description: Present consequential human decisions with a readable dossier, or decide and trace reversible choices. Covers irreversible, costly, security, contract, cross-owner and genuinely balanced choices; records the outcome in track. Agent-to-human, not h2a inter-agent negotiation.
---

# Present Decision

## Roles

For an owner request, a separate max-effort analyst sizes, drafts, repairs and produces the dossier
and questions. The conductor relays the analyst's material unchanged and follows up; it never
interprets, classifies, selects an extract or drafts. The Track writer records outcomes.

## Titles first

Name the subject and decision object in plain words, short; tell 50 dossiers apart.
Example: **Décision CI/CD — tests et dépendances**.
Use one line, no slogan. In HTML, the visible title and `<title>` must be identical.
Render it in small type in a thin band (at most 1.25rem), never a hero.

## 1. Choose the right effort

Analyst: start with what changes for the owner; agent inconvenience never justifies a dossier.

- **Decide + trace:** local, reversible operational choice, no hard trigger (no security, privacy,
  data-loss, frozen-contract or cross-owner impact). Decide alone (or keep configurable), state the
  assumption within authorization, and confirm if needed.
- **Full dossier:** irreversible or costly rollback; public/frozen contract or schema change;
  security, privacy, access, migration or retention; cross-owner/agent impact; meaningful cost,
  schedule or scope impact; balanced options; unknown criteria that could flip the outcome; or
  explicit owner request (two moderate triggers also qualify). Explain concrete owner impact.

Declare a reading budget proportional to the stakes: each self-contained question, context,
options and recommendation fit **2 minutes** (400 words). State questions and time.
No choice or risk hidden.

## 2. Ground the decision

Read the request, repo rules, decisions and `.track/` via the repo reporting workflow.
Verify claims against sources. Never edit other repos or global rules unauthorized.

Quote the **literal owner request**, dated and sourced. Map demands to questions, options or
criteria; flag departures. Use `assets/owner-criteria.template.md`.

Complex design needs independent Codex + Opus reviews; surface disagreements. Without the
required review: **Incomplete**, reversible preparation only.

## 3. Write a short, self-contained question

Analyst: use `assets/dossier-template.md` in plain words:

- the exact decision and boundary, owner benefit and risk;
- representative context: current behavior, a concrete scenario, affected people,
  constraints, sourced facts;
- **2–4 short options**, each with a one-line owner consequence and main tradeoff,
  cost and rollback; every implied choice explicit, **no nested sub-options**;
- one recommendation with reason, strongest objection, overturning condition;
- the smallest answer needed and criteria tied to the owner's words.

Explain acronyms; replace opaque codes with names and source links. Distinguish
`[FACT]` (sourced) from `[JUDGMENT]`. Separate presenter convenience from
owner value; add a brief failure scenario, no mandatory long appendix.

## 4. Audit, present, record

A missing fact, criterion or review makes the dossier **Incomplete**: ask for input, never approval.
Owner gates: read `assets/owner-gates.md`; record their outcome only from the required session's answer.

Analyst: run `assets/self-audit.md`, fix failures and re-check before handoff. Conductor: present the supplied dossier and follow up.

**Default output: a bound-surface Focus artifact or standalone portable Focus HTML, never a claude.ai artifact.**
Analyst authors `DecisionDossierDocument` JSON with its ecosystem diagram, validates against the Focus gate, and delivers via `decision-dossier`.
Penalty rules R1–R7 (`decision-dossier` skill) bind every dossier: Focus builder only, selectable cards + copyable response line, native question recommended first, 412 px zoom check, Focus publication, card repo/package origin, and non-empty R7 kicker/subtitle/body.
Declare `sentropic:diagram-intent@1` (peer editorial review checks `justification`); use `generic@2`/`archimate@2` on `0.21.0`, reserve `engram:archi@2` for L3, and map exchanges/lifecycle/data/pipelines/steps to `sequence@1`/`state@1`/`erd@1`/`dataflow@1`/`process@1`.

Refusals block output verbatim. **R10 full-viewport proof:** screenshots at 360, 412, 1440 px (light/dark, expanded/folded) showing `document.scrollingElement.scrollWidth <= window.innerWidth`, 2 equal-width cards/row in 9:16, zero clipping. Cards never record approval.
Read `assets/native-questions.md`. Conductor uses the native question tool after a decision dossier with a diagram. If unavailable, leave the decision pending.

Track writer records when `.track/` exists or the owner approves tracking:

- Create: `track decision new --kind <kind> --title <title> --workspace <workspace> --targets <targets> --context <c> --options-json <json> --recommendation <optionId> --rationale <r>`.
- Revise or migrate: `track decision dossier <decisionId> --context <c> --options-json <json> --recommendation <optionId> --rationale <r>`.
  JSON holds 2–4 options (`id`, `title`, `summary`); recommendation names one. Context-only edits need a structured dossier.
- Record the owner's choice: `track decision select <decisionId> <optionId>` (default `go`;
  `--outcome no-go` rejects). Defer with `track decision outcome <decisionId> deferred`.
- Append evidence with `track decision add-artifact`, never a rewrite.
  For a human-facing dossier use `--kind rendered-view --view-ref <stable-id>`
  (optionally `--source-dossier-hash <h>`).
- Use `--kind h2a-decision-dossier --negotiation-ref <n> --dossier-hash <h>` only for real
  negotiation evidence. Never fabricate `comprehension[]`: a chat reply is not a signed attestation.
  Never record a bridge/relay principal as the decider.

Agent-facing method; h2a negotiations stay inter-agent. Existing repo methods win.

## Embedded evidence (H1)

Use the version 2 embedded-evidence Focus schema: original bytes/digests,
citations, separate annexes. Keep material risks primary; disclose consultation
separately. Test offline search/download/back. DS in-canvas controls await
H2/H3. Never rewrite renderer/geometry.
