---
name: present-decision
description: Present consequential human decisions with a readable dossier, or decide and trace reversible choices. Covers irreversible, costly, security, contract, cross-owner and genuinely balanced choices; records the outcome in track. Agent-to-human, not h2a inter-agent negotiation.
---

# Present Decision

## Roles

For an owner request, a separate max-effort analyst sizes, drafts, repairs and produces the dossier
and questions. The conductor relays the analyst's material unchanged and follows up; it never
interprets, classifies, selects an extract or drafts. The Track writer records outcomes. See
**Owner-request role boundary** in the h2a skill.

## Titles first

Name the subject and decision object in plain words, short; tell 50 dossiers apart.
Example: **Décision CI/CD — tests et dépendances**.
Use one line, no slogan. In HTML, the visible title and `<title>` must be identical.
Render it in small type in a thin band (at most 1.25rem), never a hero.

## 1. Choose the right effort

Analyst: start with what changes for the owner; agent inconvenience never justifies one.

- **Decide + trace:** local, reversible operational choice, no hard trigger (no meaningful security,
  privacy, data-loss, frozen-contract or cross-owner impact). When an owner preference is
  missing, decide alone (or keep it configurable), state the assumption within
  existing authorization, and ask for option confirmation if needed.
- **Full dossier:** irreversible or costly rollback; public/frozen contract or data-schema change;
  security, privacy, access control, migration or retention; cross-owner/agent impact;
  meaningful cost, schedule or scope impact; strong disagreement or balanced options;
  unknown validation criteria that could flip the outcome; or explicit owner request.
  Two moderate triggers also qualify; explain the concrete owner impact, not the trigger.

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

Analyst: use `assets/dossier-template.md`; in plain words:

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
Analyst: author the `DecisionDossierDocument` JSON with its ecosystem diagram. Validate it against the Focus gate. Deliver it through the decision-dossier workflow.
Penalty rules R1–R7 bind every dossier (`decision-dossier` skill):
**R1** Focus builder only, never hand-made HTML/SVG/Mermaid;
**R2** selectable cards + copyable response line (static export reads only);
**R3** ask natively too, recommended first;
**R4** check every diagram at 412 px (overflow blocks delivery);
**R5** published artifacts use Focus publication (DS diagrams, selectable options, anchored comments);
**R6** architecture cards name repo/package;
**R7** Zones/cards carry non-empty `kicker` and `subtitle`/`body`.
R6 intent `sentropic:diagram-intent@1`: declare it on every diagram. On `0.21.0` draw architecture with `generic@2`/`archimate@2`. Reserve `engram:archi@2` (`0` steps as boxes) for L3. Keep other diagrams free of component boxes. Propose only two drawings for a new diagram, both with `sentropic:diagram-presentation@2`: the ArchiMate atlas (`archimate@2`) for architecture, the simple atlas (`generic@2`) for everything else. Keep `sequence@1`/`state@1`/`erd@1`/`dataflow@1` only in existing dossiers. Peer editorial review checks `justification`.

Refusals block output verbatim. **R10 full-viewport proof:** full-viewport screenshots at 360, 412, 1440 px. Cover light/dark, expanded/folded. Show `document.scrollingElement.scrollWidth <= window.innerWidth`, 2 equal-width cards per row in 9:16, zero clipping. Cards never record approval.
Read `assets/native-questions.md`. Conductor: use the native question tool after a decision dossier with a diagram. If unavailable, leave the decision pending.

Track writer: record when `.track/` exists or the owner approves tracking:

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
