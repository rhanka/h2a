---
name: present-decision
description: Present consequential human decisions with a readable dossier, or decide and trace reversible choices. Covers irreversible, costly, security, contract, cross-owner and genuinely balanced choices; records the outcome in track. Agent-to-human, not h2a inter-agent negotiation.
---

# Present Decision

## Titles first

Name the subject and decision object in plain words, short enough to distinguish 50 dossiers.
Example: **Décision CI/CD Sentropic — sélection des tests et graphe des dépendances**.
Use one line; no slogan or thesis. In HTML, the visible title and `<title>` must be identical.
Render it in small type in a thin band (at most 1.25rem), never a hero or a screen-filling heading.

## 1. Choose the right effort

Start with what changes for the owner; agent inconvenience never justifies one.

- **Decide + trace:** local, readily reversible, no hard trigger (no meaningful security,
  privacy, data-loss, frozen-contract or cross-owner impact). When an owner preference is
  missing, decide alone (or keep it configurable), state the assumption within
  existing authorization, and ask for option confirmation at the end if needed.
- **Full dossier:** irreversible or costly rollback; public/frozen contract or data-schema change;
  security, privacy, access control, migration or retention; cross-owner/agent impact;
  meaningful cost, schedule or scope impact; strong disagreement or balanced options;
  unknown validation criteria that could flip the outcome; or explicit owner request.
  Two moderate triggers also qualify; explain the concrete owner impact, not the trigger.

Declare a reading budget proportional to the stakes: each self-contained question, context,
options and recommendation fits **2 minutes** (aim: 400 words). State question count and total time;
no choice or risk hidden in optional evidence.

## 2. Ground the decision

Read the request, repo rules, existing decisions and `.track/` via the repo reporting workflow.
Verify claims against sources. Never edit other repos or global rules unauthorized.

Quote the **literal owner request**, dated and sourced. Map demands to questions, options or
criteria; flag departures. Use `assets/owner-criteria.template.md`.

Complex design needs independent Codex + Opus reviews; surface disagreements. Without the
required review: **Incomplete**, reversible preparation only.

## 3. Write a short, self-contained question

Use `assets/dossier-template.md`; in plain words:

- the exact decision and boundary, the owner's benefit and risk;
- representative context: current behavior, a concrete scenario, affected people,
  constraints, sourced facts;
- **2–4 short options**, each with a one-line owner consequence including its main tradeoff,
  cost and rollback; every implied choice explicit, **no nested sub-options**;
- one recommendation and its reason, strongest objection, overturning condition;
- the smallest answer needed and criteria tied to the owner's words.

Explain acronyms; replace opaque codes with meaningful names and source links. Distinguish
`[FACT]` (sourced) from `[JUDGMENT]`. Separate presenter convenience from
owner value; add a brief failure scenario, no mandatory long appendix.

## 4. Audit, present, record

A missing fact, criterion or review makes the dossier **Incomplete**: ask for that input, never approval.
Owner gates: read `assets/owner-gates.md`; record their outcome only from the required session's answer.

Run `assets/self-audit.md`; fix failures and re-check before presenting.

**Default output: a bound-surface Focus artifact or standalone portable Focus HTML, never a claude.ai artifact.**
Author the `DecisionDossierDocument` JSON (literal request, readable options, ecosystem diagram), validate it against the Focus gate, and deliver it through the decision-dossier workflow.
Owner penalty rules R1–R7 bind every dossier (`decision-dossier` skill):
**R1** Focus builder only, never hand-made HTML/SVG/Mermaid;
**R2** selectable cards + copyable response line (static export reads only; deliver both);
**R3** ask natively too, recommended first;
**R4** check every diagram zoomed at 412 px (overflow blocks delivery);
**R5** published artifacts use Focus publication (DS diagrams, selectable options, commentable anchored blocks);
**R6** architecture cards name repo/package (`origin {repo, path}`);
**R7** R7 zones/cards carry non-empty `kicker` and `subtitle`/`body`.
Profiles & R6 `sentropic:diagram-intent@1`: on `0.21.0`, use `generic@2`/`archimate@2` for architecture (with R6 repo/package origin and R7 zone `kicker`+`subtitle`); `engram:archi@2` (`0` steps-as-boxes) activates at L3 (`>= 0.22.x`). Standalone non-architecture diagrams (`0` component boxes): `sequence@1` for actor exchanges (never `process@1`), `state@1` for lifecycle, `erd@1` for data, `dataflow@1` for pipelines, `process@1` for step workflows. Peer review audits `justification` for editorial fit.

Refusals block output verbatim. **R10 full-viewport proof:** capture full-viewport screenshots (never element clips) at **360, 412 and 1440 px** (light/dark, expanded/folded), proving `document.scrollingElement.scrollWidth <= window.innerWidth`, 2 equal-width cards/row in 9:16, and zero clipping. Cards never record approval.
Read `assets/native-questions.md`, then use the native question tool after a decision dossier with a diagram; if unavailable, leave the decision pending.

Record when `.track/` exists or the owner approves tracking:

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
