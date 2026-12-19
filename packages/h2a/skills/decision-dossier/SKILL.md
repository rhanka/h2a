---
name: decision-dossier
description: Author, validate, preview, publish and review Focus decision dossiers and informational reports using MCP tools only. Defers effort sizing to present-decision, imports Focus writing rules byte-for-byte, and hands decision recording to the single Track writer.
---

# Decision Dossier

## When

**Role boundary:** apply **Owner-request role boundary** in the h2a skill. For an owner request, a separate max-effort analyst sizes, authors, validates, and prepares the Focus dossier; the conductor never authors or publishes a decision dossier and only relays the analyst's dossier unchanged.

**Owner decisions (DEC-120):** Q1 (« A : max littéral ») — require literal `max` on a permitted model; if none is available, work waits even when an `xhigh` seat is free (never silently substitute `xhigh`). Q2 (« A : toi seul ») — only the owner selects an extract when boundaries are unclear; an instruction to send an extract never expands permission to the surrounding turn.

Defer to `present-decision` to choose the right effort level for the owner's stakes:

- **Decide-and-trace** — local, readily reversible, clear existing pattern.
- **Quick ask** — one low-stakes preference with 2–3 clear options and cheap rollback.
- **Decision dossier** — irreversible or costly rollback, public/frozen contract or schema change, security/access/migration risk, cross-owner impact, balanced trade-offs, or explicit owner request.

Do not duplicate `present-decision`'s owner-criteria table or self-audit here; follow `present-decision` for effort sizing and grounding, then apply this skill to author, validate, preview, publish, and review the Focus document (`DecisionDossierDocument` or `ReportDocument`).

## Owner penalty rules (MUST)

The owner penalised the 05/12 deliveries and added strict rules on 05/12 and 06/12. Seven rules (R1–R7) apply to every dossier from now on. Each one is a delivery blocker; a violated rule means no dossier is delivered.

- **R1 — Focus builder only.** An owner dossier is never produced outside the Focus builder. If the builder refuses or is blocked, wait or fix the input (`h2a_focus_check` refusals, schema, scene). No hand-made HTML/SVG/Mermaid fallback, ever.
- **R2 — The owner must be able to answer.** The delivered version offers selectable option cards and a copyable answer line (`Réponse : D1 A · D2 B`). A script-free static export is for reading only and never replaces the interactive Focus version: deliver both, and say which one records nothing.
- **R3 — Ask natively too.** Every question is also asked through the host's native question tool (for example `AskUserQuestion` in Claude Code), recommended option first and labelled as recommended, so the owner answers in one gesture; the answer is recorded in track.
- **R4 — Zoom check before delivery.** Inspect every diagram zoomed at 412 px width as well as in the overview: zones contain their cards and no text is clipped. A narrow-view overflow or geometry diagnostic blocks delivery.
- **R5 — Focus publication with selectable options and commentable anchored blocks.** A dossier published as an artifact must be a Focus publication (`h2a_focus_publish` / `h2a_focus_submit_build` with `publish`) with selectable options and COMMENTABLE anchored blocks. Use the design system for any diagram included.
- **R6 — Card origin on every architecture card.** Every architecture card names its repository and package (`origin {repo, path}`, reflected in the card origin / footer).
- **R7 — Non-empty kicker and subtitle/body on every R7 zone and card.** Every R7 card and zone requires non-empty `kicker` AND `subtitle`/`body` — for every zone container, `presentation.entities["entity:<zone>"].text = { kicker, title, subtitle }` (and `kicker`, `title`, `body` on every card) — else the build refuses with « R7 container occurrence:e.<zone> requires non-empty kicker and subtitle text ».

### Penalty log

- **2026-12-05 — owner penalty (1 point, R1–R4).** « non conforme design system (diagrammes compris). pénalité de 1 à reporter à swarm dans la skill decision dossier. résultat : rien n'est sélectionnable, je ne peux pas répondre à ce dossier de façon fluide ». Cause: the delivered dossier left the design-system builder on the diagram and on the answer surface. Owner outcome: penalised, nothing selectable, no fluid answer. Transfer to swarm: rules R1–R4 above bind every later dossier of this skill.
- **2026-12-05 — owner penalty (+1 point, R5).** « https://claude.ai/artifact/LQBHoQ32fZ3x2jSutjDvfw c'est encore un decision dossier non conforme : 1 point additionnel de pénalité (diagramme, + non sélectionnable pour les choix, non commentables etc) ». Cause: hand-made claude.ai artifact page delivered outside the Focus publication path, without DS diagrams, selectable options, or commentable anchored blocks. Transfer to swarm: rule R5 above binds every published artifact.
- **2026-12-05 — owner penalty (10 points).** « c'est quoi cette merde ultime : 10 points de penalité sur le decision dossier… ca devrait jamais arriver une telle merde ». Analysis: conductor wrote and published a hand-made 17-decision page; rules: a conductor never writes or publishes a decision page; a withdrawn dossier is taken out of reach.
- **2026-12-06 — owner decision (R7).** Strict R7 presentation rule: every R7 card and zone must declare non-empty `kicker` and `subtitle`/`body` (`presentation.entities["entity:<zone>"].text = { kicker, title, subtitle }`); missing container text is a blocking build refusal.

## Write

<!-- FOCUS-WRITING-START -->
## Prepare a dossier the owner can read on its own

- Write `title` and `subject` as non-empty single lines of at most 100
  characters. Name the concrete subject and what the owner must decide:
  “Garden shed — choose its location”, not “Ratify the plan”. Review their
  meaning against the request; the gate checks length and form, not meaning.
- Quote the owner's literal request in `readability.ownerRequestQuote`.
  Preserve their words and trace how the questions serve them. Never invent
  a quotation. If no request exists, set `noOwnerRequest: true`; this blocks
  presentation until the request is established. Do not combine it with a quote.
- State the scope and why it matters to the owner in `readability.stakes`:
  cost, disruption, consequences, reversibility. Declare `stakesLevel`: `low`
  for a small reversible inconvenience, `medium` for meaningful cost or
  disruption, `high` for lasting, contractual or major personal impact.
- Set `readingBudgetMinutes` proportionately: at most 2 / 8 / 30 minutes for
  low / medium / high stakes, including shared context and glossary. These
  caps are defaults, not permission to inflate the stakes or fill the budget.
- Each question needs representative `context`, 2–4 short options, a
  `recommendedOptionId`, and a short reason in `recommendedAnswer`. Context
  must explain the situation, scope and trade-off without making the reader
  chase another document or decode an identifier.
  Keep questions and recommendations to one line of at most 300 characters,
  option-set titles to 100. No nested lists or inline a/b branches.
- Each option needs a one-line `consequence` for the owner. Labels are at most
  100 characters, consequences 160, optional bodies/comments 300. Keep them
  flat: no nested lists, inline a/b branches or multiple decisions in one
  option. Move essential explanation to question context.
- Estimate `readingTimeMinutes` for each question, context and options together:
  positive and at most 2 minutes. The gate checks a 180-word/minute lower bound.
  Allow time to understand the trade-off, not just pronounce the words. Shorten
  or split long questions; never understate the time to pass the gate.
- Every option set names its `questionId`; every decision, orientation or
  amendment outcome names the question it resolves. Choice-bearing prose also
  names its question. Audit *every* implied commitment, including defaults,
  rollout, spending and permissions. Split independent commitments into explicit
  questions. A reference alone does not prove that the question covers the text.
- Prefer plain words to codes such as `L06b`, `MH-L3`, `R5` or build identifiers,
  and to unexplained acronyms. If necessary, define each term in
  `readability.glossary` with a meaning the owner understands. The renderers show
  this glossary. Each definition must stand alone in plain words, with no
  self-reference or other code, even one defined elsewhere in the glossary.
- Give each section a descriptive Markdown heading. Use a short subheading or
  a bold lead when a paragraph needs a title. Develop one point across 2
  connected sentences, with a 3rd when it adds a condition or consequence.
  Use bullets for distinct items and bold for the fact or choice to find again.
- Write quantities, dates, durations and percentages in digits, with units.
  Put the essential point first in your own words. Choose headings and leads
  for the subject. No opening label is required.
- Focus's mobile profile C allows 20 words per sentence, 60 per paragraph
  or individual list item and 3 sentences per paragraph. Aim for 2 sentences.
  An introductory paragraph and each bullet have independent budgets. Use
  profile B in explanatory annexes (25 words per sentence, 80 per block,
  3 sentences per paragraph, aim for 20 words per sentence). Table cells
  each have their own budget. Keep conditions that affect the choice beside it.
- Choose punctuation for meaning. Keep opaque identifiers and hashes in
  structured references. Preserve the owner's quotation exactly.
- On `prose` and `question` sections, optional `inputs[]` (`{ ref, kind, label? }`,
  non-blank strings, `label` ≤ 12 words and ≤ 100 characters) declare prerequisite
  artefacts with unique `ref` values (including across a linked `prose` and
  `question` sharing `prose.questionId === question.id`), and optional
  `completionCriterion` states a short verifiable exit condition (1 sentence within the active limit, ≤ 160 characters).
- A diagram is optional. Add one only when it genuinely helps explain a
  workflow, a sequence, or a data model. Never add an architecture diagram by default.
- Declare `sentropic:diagram-intent@1` (`contract: "engram-diagram-intents-1"`,
  `purpose`, `justification`, optional `subjectRepos`) on diagram sections (strictly
  validated whenever declared, required immediately on `archi@2`, and mandatory
  on all sections once `0.22.x` ships). On `0.21.0`, show components,
  architecture or deployment with `generic@2` or `archimate@2` (`diagram-presentation@2`
  with non-empty `kicker`+`subtitle`/`body` and `ds-layout-hints@2`). Target
  architecture profile `engram:archi@2` (`profileRefs: ["archi@2", "generic@2"]`,
  pending `>= 0.22.x`) restricts boxes to repo-managed components only (zero
  steps, states, decisions, documents or actor actions; component reuse gets
  `>= 2` data-flow arrows on 1 entity, never 2 boxes). Non-architecture intents
  (`process@1`, `sequence@1`, `state@1`, `erd@1`, `dataflow@1`) are accepted
  standalone without an architecture diagram and carry zero `archi@2` boxes
  (never use `process@1` for components or actor-to-actor exchanges).
- In a portable `diagram` section, supply `kind`, `id`, `targetRef`, a one-sentence
  `alt`, and a diagram-core semantic document in `scene`. The Focus 0.6 inline
  envelope also requires `syntax: "mermaid"` and a non-empty `source`. Use a
  textual fallback for other readers. The portable renderer reads `scene`.
  A host can resolve a reference section with `sourceRef` and `renderComponent`.

### Author a diagram-core scene

- Set `documentId` to `document:<id>`, `schemaVersion` to
  `{ "major": 1, "minor": 1 }`, and `revision` to a nonnegative integer.
  Declare the profile in `profileRefs`. Supply maps for `entities`, `relations`,
  `ports`, `typeDefinitions` and `resources`, and an `extensions` array.
  Leave unused maps empty. Omit views, positions, sizes and route coordinates.
- Key entities by `entity:<id>` and relations by `relation:<id>`. Each record
  carries its matching `id`, `profile`, `type` and typed `attributes`. For
  example, use `{ "kind": "text", "value": "Reader" }` for the `name` attribute.
  A relation adds `endpoints` whose `role` and `target` follow its profile.
- On `0.21.0`, use `generic@2` or `archimate@2` for architecture (combinable,
  supporting `diagram-presentation@2` and `ds-layout-hints@2`). Once `>= 0.22.x`
  and `engram:archi@2` ship, every architecture card declares `ownershipScope`
  (`this-repo | other-repo | third-party`), `managingRepo` or `vendorRef`,
  `lifecycle` (`current | new | changed`), and explicit `qualifiedPath`
  (`repo › lib › module › function`) below `repo` rank; include a legend so
  colour is never the only carrier; label data-flow arrows with byte-bound
  `dataPayload` (R8 default until a process-arrow variant is decided); omit
  `grids.root.stage_columns` over bare cards so 9:16 renders 2 equal-width
  cards per row. The builder refuses immediately on any error.
  Use `sequence@1` for actor-to-actor exchanges, `state@1` for lifecycles,
  `process@1` for step workflows, `erd@1` for data models, `dataflow@1` for
  pipelines, and `generic@1` for legacy macros.
- Follow the [diagram-core profiles](https://github.com/rhanka/sent-tech-design-system/tree/69769139/packages/diagram-core/src/profiles)
  for entity and relation types, endpoint roles, and typed attributes. Use
  `buildDossierViews` from `@sentropic/design-system-elements/dossier-views`
  to validate and lay out the scenes. Use `mountDossier` or
  `assembleStandaloneDossier` from the same package for live folding.
  Use short labels and check the rendered result in the intended surface.

Bad: “Ratify L06b under MH-L3? A: migrate, with a/b variants. B: defer.”
The request, stakes, consequences and recommendation are missing; several
choices are hidden behind codes.

Good (about one minute):
> Your request: “Keep the garden shed handy without spoiling the terrace view.”
> Stakes: the wrong spot means a longer walk every week or a blocked view for years.
> Question: where should the shed go? The permit covers both spots; only comfort differs.
> Side wall: a short walk and a clear terrace view.
> Back of garden: a longer walk, invisible from the house.
> Recommendation: side wall, because it meets both parts of your request.

Encode the good example as one question, two linked options, the recommended
option's id and reason, the literal quote and stakes, a declared stakes level,
and reading estimates. Let the renderer arrange the supplied questions/options;
never hand-author four parallel walls of text or imply that snapshot cards are
clickable.
<!-- FOCUS-WRITING-END -->

## Diagram authoring additions (decision-dossier only)

- Select the diagram profile only in `scene.profileRefs` (for example
  `"profileRefs": ["generic@2"]`, with each entity `profile` set to a declared
  profile). Never write a `diagramType` field: the builder refuses it with
  "diagramType was removed; remove the field and declare the diagram-core profile in scene.profileRefs".
  Incomplete skeleton (the builder requires at least one entity, so add one valid entity before building): `{ "documentId": "document:fig-1", "schemaVersion": { "major": 1, "minor": 1 }, "revision": 0, "profileRefs": ["generic@2"], "entities": {}, "relations": {}, "ports": {}, "typeDefinitions": {}, "resources": {}, "extensions": [] }`.
- Process views (`process@1`) authoring rules (owner decision 10/12): step cards
  are 16:9 (never the components ratio) with centred content and no icons;
  numbering in the corner is optional (`1`, `2`… or `A`, `B`…). Step backgrounds
  are tinted when the view declares a palette (rule B); suggest C (always tinted,
  like Archify). Both apply only once the design system supports the palette on
  process views: DS 0.22.0 refuses it for `process@1`, so do not declare a palette
  there today. The
  FORBIDDEN rules above still apply (no components, no actor-to-actor exchanges).

## Do

Use **MCP tools only** for every Focus, artifact, review, and coordination step. Never invoke raw shell CLI commands for Focus or h2a from a bash tool.

### 1. Select template and author `dossier.json`

- Call `h2a_focus_template` (`{ kind: "dossier" }` for a v1 decision dossier, `{ kind: "evidence" }` for a v2 embedded-evidence decision dossier, or `{ kind: "all" }`).
- Write `dossier.json` inside the current workspace (never under `/tmp`) and replace every placeholder.
- **Anchor and identity discipline (R1–R6):**
  - Every entity `id` (sections, options, sources, citations, evidence groups, annexes) must be unique across the document (R2), 1–128 characters with no whitespace or control characters (R5), and distinct from `doc.ref` which is reserved for the header anchor (R6).
  - `focus:<doc.ref>` must fit within 128 characters, and canonical `dossier.json` must not exceed 1 048 576 UTF-8 bytes.
  - Across revisions, keep each existing `id`'s family and `kind` unchanged (R3) and never reuse a retired `id` (R4).
- **Closed schemas (no unknown fields):**
  - **Decision dossier (v1, `1.2.0`):** `ref`, `subject`, `title`, `hash`, `cursor`, `readability` (`ownerRequestQuote` or `noOwnerRequest`, `stakes`, `stakesLevel`, `readingBudgetMinutes`, optional `glossary`), `sections` (`prose`, `question`, `optionSet`, `outcome`, `amendmentTrace`, `diagram`), `interactions: []`, `provenance` (`source`, `readAt`), `amendmentTrace: []`.
  - **Decision dossier with embedded evidence (v2, `2.2.0`):** same as v1 plus `schemaVersion: 2`, `sources[]` (base64 `data`, exact decoded `sha256` hex and byte `size`, frozen `origin`, plus `width`/`height`/`alt` for images), `citations[]`, `evidenceGroups[]`, and `annexes[]`.
  - **Informational report (`ReportDocument:1.1.0`):** `kind: "report"`, `schemaVersion: 2`, `sources`, `citations`, `evidenceGroups`, `annexes`, `interactions: []`, `readability`, and `sections` restricted strictly to `prose`, `diagram`, and `amendmentTrace` (no `question`, `optionSet`, or `outcome`).
  - **Diagrams:** follow the diagram-core scene grammar above and pick the profile from the table below (`@sentropic/design-system-elements@0.21.0`).

#### Diagram profile & R6 intent table (`@sentropic/design-system-elements@0.21.0` & `engram-diagram-intents-1`)

| Profile (`scene.profileRefs`) | R6 `purpose` | Status | Use for | Rules |
| --- | --- | --- | --- | --- |
| `generic@2` / `archimate@2` | *(0.21.0 active)* | **AVAILABLE** | Architecture, components, zones, deployment (`0.21.0`) | R6 card `origin {repo, path}` (repo & package on every card); R7 non-empty `kicker` + `subtitle` on every zone and `kicker` + `body` on every card. |
| `archi@2` (+ `generic@2` legend) | `architecture-components`, `architecture-mixed-erd`, `architecture-deployment` | **PENDING L3 (`engram:archi@2` + `ds >= 0.22.x`)** | Target architecture, components, zones, deployment | Refused by `0.21.0`; activates at L3. R1–R5: boxes = repo-managed components only (`0` steps/actions/docs); reuse = `>= 2` data-flow arrows on `1` entity; `ownershipScope` + `managingRepo`/`vendorRef` + `lifecycle` + legend; `qualifiedPath` below `repo` rank; `dataPayload` on arrows (R8 default); 2 equal-width cards/row in 9:16. |
| `sequence@1` | `actor-sequence` | **AVAILABLE** | Actor-to-actor exchanges, lifelines, sync/async/return messages | Required profile when diagramming actor-to-actor exchanges; standalone without architecture; `0` `archi@2` boxes. |
| `state@1` | `state-lifecycle` | **AVAILABLE** | Lifecycle / finite-state machines | Standalone without architecture; `0` `archi@2` boxes. |
| `erd@1` | `data-model` | **AVAILABLE** | Entity-relationship / data models | Accepts `erd@1` scenes or Mermaid `erDiagram`; standalone; `0` `archi@2` boxes. |
| `process@1` | `process-flow` | **AVAILABLE (step workflows only)** | Sequential workflow steps | **FORBIDDEN** for components (use `generic@2`/`archimate@2` on `0.21.0`, `archi@2` at L3) and **FORBIDDEN** for actor-to-actor exchanges (use `sequence@1`). Standalone without architecture; `0` `archi@2` boxes. **Background rule (owner decision 10/12): B** — step backgrounds are tinted when the view declares a palette; **suggest C** — always tinted like Archify. Both apply only once the design system supports the palette on process views (DS 0.22.0 refuses it for `process@1`: do not declare one today). |
| `dataflow@1` | `data-pipeline` | **AVAILABLE** | Data-flow pipelines | Standalone without architecture; `0` `archi@2` boxes. |
| `generic@1` | *(legacy)* | **AVAILABLE (legacy)** | Ecosystem macros (`ecosystem:overview`) | Legacy macro compatibility only. |

- **R6 editorial review (human/peer):** mechanical gates enforce `sentropic:diagram-intent@1` JCS/`fnv1a64` integrity and zero component boxes in non-architecture diagrams; peer review MUST also audit `justification` to confirm the chosen diagram family fits the decision subject.

#### Active `0.21.0` R7 `generic@2` scene example (compiling baseline until L3)

```json
{
  "documentId": "document:r7-example", "schemaVersion": { "major": 1, "minor": 1 }, "revision": 0,
  "profileRefs": ["generic@2"], "typeDefinitions": {},
  "entities": {
    "entity:client": { "id": "entity:client", "profile": "generic@2", "type": "container", "attributes": { "name": { "kind": "text", "value": "Client" } } },
    "entity:plateforme": { "id": "entity:plateforme", "profile": "generic@2", "type": "container", "attributes": { "name": { "kind": "text", "value": "Plateforme" } } },
    "entity:stockage": { "id": "entity:stockage", "profile": "generic@2", "type": "container", "attributes": { "name": { "kind": "text", "value": "Stockage" } } },
    "entity:ui": { "id": "entity:ui", "profile": "generic@2", "type": "node", "attributes": { "name": { "kind": "text", "value": "Navigateur" } } },
    "entity:api": { "id": "entity:api", "profile": "generic@2", "type": "node", "attributes": { "name": { "kind": "text", "value": "Passerelle" } } },
    "entity:db": { "id": "entity:db", "profile": "generic@2", "type": "node", "attributes": { "name": { "kind": "text", "value": "Registre" } } }
  },
  "relations": {
    "relation:c1": { "id": "relation:c1", "profile": "generic@2", "type": "contains", "endpoints": [{ "role": "parent", "target": "entity:client" }, { "role": "child", "target": "entity:ui" }], "attributes": {} },
    "relation:c2": { "id": "relation:c2", "profile": "generic@2", "type": "contains", "endpoints": [{ "role": "parent", "target": "entity:plateforme" }, { "role": "child", "target": "entity:api" }], "attributes": {} },
    "relation:c3": { "id": "relation:c3", "profile": "generic@2", "type": "contains", "endpoints": [{ "role": "parent", "target": "entity:stockage" }, { "role": "child", "target": "entity:db" }], "attributes": {} },
    "relation:l1": { "id": "relation:l1", "profile": "generic@2", "type": "link", "endpoints": [{ "role": "source", "target": "entity:ui" }, { "role": "target", "target": "entity:api" }], "attributes": { "label": { "kind": "text", "value": "appelle" } } },
    "relation:l2": { "id": "relation:l2", "profile": "generic@2", "type": "link", "endpoints": [{ "role": "source", "target": "entity:api" }, { "role": "target", "target": "entity:db" }], "attributes": { "label": { "kind": "text", "value": "écrit" } } }
  },
  "ports": {}, "resources": {},
  "extensions": [
    { "namespace": "sentropic:diagram-presentation", "schemaVersion": "2", "scope": { "kind": "document" }, "validation": "validated", "contentHash": "fnv1a64:ec00898368d77936", "source": "{\"anatomy\":\"v1\",\"entities\":{\"entity:client\":{\"text\":{\"kicker\":\"Zone\",\"title\":\"Client\",\"subtitle\":\"Poste utilisateur\"}},\"entity:plateforme\":{\"text\":{\"kicker\":\"Zone\",\"title\":\"Plateforme\",\"subtitle\":\"Services centraux\"}},\"entity:stockage\":{\"text\":{\"kicker\":\"Zone\",\"title\":\"Stockage\",\"subtitle\":\"Persistance locale\"}},\"entity:ui\":{\"anatomy\":\"v1\",\"icon\":\"web\",\"text\":{\"kicker\":\"Interface\",\"title\":\"Navigateur\",\"body\":\"Affiche le dossier\",\"footer\":\"sentropic · ui\"}},\"entity:api\":{\"anatomy\":\"v1\",\"icon\":\"api\",\"text\":{\"kicker\":\"Composant\",\"title\":\"Passerelle\",\"body\":\"Route les appels\",\"footer\":\"h2a · packages/h2a\"}},\"entity:db\":{\"anatomy\":\"v1\",\"icon\":\"db\",\"text\":{\"kicker\":\"Données\",\"title\":\"Registre\",\"body\":\"Stocke les révisions\",\"footer\":\"track · packages/track\"}}}}" },
    { "namespace": "sentropic:ds-layout-hints", "schemaVersion": "2", "scope": { "kind": "document" }, "validation": "validated", "contentHash": "fnv1a64:b3928514ba5b1826", "source": "{\"vocabulary\":\"ds-layout-hints@2\",\"mode\":\"stage-columns\",\"grids\":{\"root\":{\"stage_columns\":[\"client\",\"plateforme\",\"stockage\"],\"transverse_bands\":[{\"id\":\"tier\",\"items\":[\"entity:client\",\"entity:plateforme\",\"entity:stockage\"]}],\"cells\":{\"entity:client\":{\"column\":\"client\"},\"entity:plateforme\":{\"column\":\"plateforme\"},\"entity:stockage\":{\"column\":\"stockage\"}}}}}" }
  ]
}
```

#### Target `engram:archi@2` + `sentropic:diagram-intent@1` positive witness (pending L3, `ds >= 0.22.x`)

```json
{
  "documentId": "document:archi-gate-v3", "schemaVersion": { "major": 1, "minor": 1 }, "revision": 0,
  "profileRefs": ["archi@2", "generic@2"], "typeDefinitions": {},
  "entities": {
    "entity:pkg-focus": { "id": "entity:pkg-focus", "profile": "archi@2", "type": "package", "attributes": { "name": { "kind": "text", "value": "focus" }, "form": { "kind": "enum", "value": "library" }, "version": { "kind": "text", "value": "0.7.0" }, "role": { "kind": "text", "value": "Validation des dossiers Focus" }, "lifecycle": { "kind": "enum", "value": "changed" }, "ownershipScope": { "kind": "enum", "value": "this-repo" }, "managingRepo": { "kind": "text", "value": "h2a" }, "qualifiedPath": { "kind": "text", "value": "h2a › focus" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/focus/package.json" }] } } },
    "entity:mod-digest": { "id": "entity:mod-digest", "profile": "archi@2", "type": "component", "attributes": { "name": { "kind": "text", "value": "digest" }, "form": { "kind": "enum", "value": "module" }, "role": { "kind": "text", "value": "Empreinte canonique JCS" }, "lifecycle": { "kind": "enum", "value": "current" }, "ownershipScope": { "kind": "enum", "value": "this-repo" }, "managingRepo": { "kind": "text", "value": "h2a" }, "qualifiedPath": { "kind": "text", "value": "h2a › focus › digest" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/focus/src/editing/digest.ts" }] } } },
    "entity:fn-gate": { "id": "entity:fn-gate", "profile": "archi@2", "type": "component", "attributes": { "name": { "kind": "text", "value": "checkArchi" }, "form": { "kind": "enum", "value": "function" }, "role": { "kind": "text", "value": "Valide le graphe de composants" }, "lifecycle": { "kind": "enum", "value": "new" }, "ownershipScope": { "kind": "enum", "value": "this-repo" }, "managingRepo": { "kind": "text", "value": "h2a" }, "qualifiedPath": { "kind": "text", "value": "h2a › focus › checkArchi" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/focus-kit/src/archi-gate.js" }] } } },
    "entity:svc-keyring": { "id": "entity:svc-keyring", "profile": "archi@2", "type": "service", "attributes": { "name": { "kind": "text", "value": "Keyring" }, "form": { "kind": "enum", "value": "backend" }, "serviceModel": { "kind": "enum", "value": "on-prem" }, "granularity": { "kind": "enum", "value": "module" }, "role": { "kind": "text", "value": "Signe et vérifie les clés locales" }, "lifecycle": { "kind": "enum", "value": "current" }, "ownershipScope": { "kind": "enum", "value": "this-repo" }, "managingRepo": { "kind": "text", "value": "h2a" }, "qualifiedPath": { "kind": "text", "value": "h2a › h2a › keyring" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/src/index.ts" }] } } },
    "entity:svc-artifacts": { "id": "entity:svc-artifacts", "profile": "archi@2", "type": "service", "attributes": { "name": { "kind": "text", "value": "Artifacts" }, "form": { "kind": "enum", "value": "backend" }, "serviceModel": { "kind": "enum", "value": "on-prem" }, "granularity": { "kind": "enum", "value": "package" }, "role": { "kind": "text", "value": "Publie les bundles Focus" }, "lifecycle": { "kind": "enum", "value": "current" }, "ownershipScope": { "kind": "enum", "value": "other-repo" }, "managingRepo": { "kind": "text", "value": "sentropic" }, "qualifiedPath": { "kind": "text", "value": "sentropic › artifacts" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/package.json" }] } } },
    "entity:store-s3": { "id": "entity:store-s3", "profile": "archi@2", "type": "store", "attributes": { "name": { "kind": "text", "value": "MinIO S3" }, "form": { "kind": "enum", "value": "object-store" }, "writerPolicy": { "kind": "enum", "value": "single-writer" }, "dataClass": { "kind": "enum", "value": "internal" }, "serviceModel": { "kind": "enum", "value": "on-prem" }, "granularity": { "kind": "enum", "value": "package" }, "role": { "kind": "text", "value": "Stockage objet des archives" }, "lifecycle": { "kind": "enum", "value": "current" }, "ownershipScope": { "kind": "enum", "value": "third-party" }, "vendorRef": { "kind": "text", "value": "vendor:minio-s3" }, "qualifiedPath": { "kind": "text", "value": "vendor:minio-s3 › s3" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "vendor:minio-s3" }] } } },
    "entity:leg": { "id": "entity:leg", "profile": "generic@2", "type": "legend", "attributes": { "name": { "kind": "text", "value": "Statuts" } } },
    "entity:k-ex": { "id": "entity:k-ex", "profile": "generic@2", "type": "legend-key", "attributes": { "name": { "kind": "text", "value": "Existant" }, "category": { "kind": "text", "value": "existing" } } },
    "entity:k-new": { "id": "entity:k-new", "profile": "generic@2", "type": "legend-key", "attributes": { "name": { "kind": "text", "value": "Nouveau" }, "category": { "kind": "text", "value": "new" } } },
    "entity:k-3p": { "id": "entity:k-3p", "profile": "generic@2", "type": "legend-key", "attributes": { "name": { "kind": "text", "value": "Tiers hors dépôt" }, "category": { "kind": "text", "value": "third-party" } } }
  },
  "relations": {
    "relation:p1": { "id": "relation:p1", "profile": "archi@2", "type": "partOf", "endpoints": [{ "role": "source", "target": "entity:mod-digest" }, { "role": "target", "target": "entity:pkg-focus" }], "attributes": { "lifecycle": { "kind": "enum", "value": "current" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/focus/src/editing/digest.ts" }] } } },
    "relation:p2": { "id": "relation:p2", "profile": "archi@2", "type": "partOf", "endpoints": [{ "role": "source", "target": "entity:fn-gate" }, { "role": "target", "target": "entity:pkg-focus" }], "attributes": { "lifecycle": { "kind": "enum", "value": "new" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/focus-kit/src/archi-gate.js" }] } } },
    "relation:lk1": { "id": "relation:lk1", "profile": "generic@2", "type": "contains", "endpoints": [{ "role": "parent", "target": "entity:leg" }, { "role": "child", "target": "entity:k-ex" }], "attributes": {} },
    "relation:lk2": { "id": "relation:lk2", "profile": "generic@2", "type": "contains", "endpoints": [{ "role": "parent", "target": "entity:leg" }, { "role": "child", "target": "entity:k-new" }], "attributes": {} },
    "relation:lk3": { "id": "relation:lk3", "profile": "generic@2", "type": "contains", "endpoints": [{ "role": "parent", "target": "entity:leg" }, { "role": "child", "target": "entity:k-3p" }], "attributes": {} },
    "relation:df1": { "id": "relation:df1", "profile": "archi@2", "type": "calls", "endpoints": [{ "role": "source", "target": "entity:mod-digest" }, { "role": "target", "target": "entity:svc-keyring" }], "attributes": { "lifecycle": { "kind": "enum", "value": "current" }, "protocol": { "kind": "enum", "value": "ipc-unix" }, "dataPayload": { "kind": "text", "value": "clé publique Ed25519" }, "label": { "kind": "text", "value": "appelle [ipc-unix] · clé publique Ed25519" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/src/index.ts" }] } } },
    "relation:df2": { "id": "relation:df2", "profile": "archi@2", "type": "calls", "endpoints": [{ "role": "source", "target": "entity:fn-gate" }, { "role": "target", "target": "entity:svc-keyring" }], "attributes": { "lifecycle": { "kind": "enum", "value": "new" }, "protocol": { "kind": "enum", "value": "ipc-unix" }, "dataPayload": { "kind": "text", "value": "empreinte JCS SHA-256" }, "label": { "kind": "text", "value": "appelle [ipc-unix] · empreinte JCS SHA-256" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/focus-kit/src/archi-gate.js" }] } } },
    "relation:df3": { "id": "relation:df3", "profile": "archi@2", "type": "calls", "endpoints": [{ "role": "source", "target": "entity:fn-gate" }, { "role": "target", "target": "entity:svc-artifacts" }], "attributes": { "lifecycle": { "kind": "enum", "value": "new" }, "protocol": { "kind": "enum", "value": "http-rest" }, "dataPayload": { "kind": "text", "value": "bundle focus-dossier/1" }, "label": { "kind": "text", "value": "appelle [http-rest] · bundle focus-dossier/1" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/focus-kit/src/archi-gate.js" }] } } },
    "relation:df4": { "id": "relation:df4", "profile": "archi@2", "type": "accesses", "endpoints": [{ "role": "source", "target": "entity:svc-artifacts" }, { "role": "target", "target": "entity:store-s3" }], "attributes": { "lifecycle": { "kind": "enum", "value": "current" }, "mode": { "kind": "enum", "value": "write" }, "protocol": { "kind": "enum", "value": "s3" }, "dataPayload": { "kind": "text", "value": "archive immuable tar.zst" }, "label": { "kind": "text", "value": "écrit [s3] · archive immuable tar.zst" }, "evidence": { "kind": "collection", "items": [{ "kind": "text", "value": "packages/h2a/package.json" }] } } }
  },
  "ports": {}, "resources": {},
  "extensions": [{ "namespace": "sentropic:diagram-intent", "schemaVersion": "1", "scope": { "kind": "document" }, "validation": "validated", "contentHash": "fnv1a64:f9b7fde50468cf0c", "source": "{\"contract\":\"engram-diagram-intents-1\",\"justification\":\"Composants gérés par h2a, sentropic et un stockage objet tiers impliqués dans la vérification et la publication Focus.\",\"purpose\":\"architecture-components\",\"subjectRepos\":[\"h2a\"]}" }]
}
```

### 2. Validate through the gate

- **Never render outside this builder (R1).** A refusal or a blocked builder is answered by waiting or fixing the input, never by hand-made HTML, SVG or Mermaid.
- Always call `h2a_focus_check` (`{ input }` or `{ input, previousManifest }` for a revision) before any preview or publication.
- Fix every structured refusal at its reported field path and re-run `h2a_focus_check` until `ok: true`.
- Never deduce document validity from HTML rendering alone, never drop evidence to bypass a refusal, and never fabricate or alter `ownerRequestQuote`.

### 3. Build off-loop asynchronously and deliver (`output` and/or `publish`)

- **Preferred async workflow (`h2a_focus_submit_build` → `h2a_focus_build_result`):**
  1. Call `h2a_focus_submit_build` (`{ input, output?, publish?, mode?, target?, renderer?, themeCss?, themeId? }`) — `output` writes the standalone `.html` file inside the workspace, `publish` (`{}` or `{ federation?, workspaceRef?, previousManifest?, expectedCurrentReleaseId?, title? }`) publishes the immutable `focus-dossier/1` release (`dossier.json`, `focus.manifest.json`, and derived `views.json`) via `publishFocusRelease` (`artifacts_ensure` + `artifacts_publish` on the bound Sentropic artifact surface), or pass **both** in one job. Validation runs immediately and returns `{ ok: true, jobId, state: "queued" }` right away; heavy diagram routing and rendering run in a dedicated child worker off the central event loop and survive client reconnects in central MCP mode (in direct stdio mode, closing the server cancels active jobs).
  2. Retrieve the result with `h2a_focus_build_result` (`{ jobId, waitMs? }`, bounded up to `20000` ms, default `15000` ms). If `state` is `"queued"` or `"running"`, call `h2a_focus_build_result` again with the same `jobId` until `state` is `"succeeded"` (`output`, `bytes`, `warnings`, `publish`) or `"failed"` (`error`, structured `refusals`).
- **Offline standalone export & compatibility fallback:**
  - `h2a_focus_submit_build({ input, output })` + `h2a_focus_build_result({ jobId })` (or bounded compatibility wrapper `h2a_focus_build({ input, output })`, which uses the same off-loop worker and returns `{ ok: true, pending: true, jobId, state, output }` instead of dropping or aborting if its bounded wait expires) builds portable offline HTML. Check `warnings` for DS layout refusals and correct the affected scenes before publication.
- **Central / bound publication rules (`h2a_focus_submit_build` with `publish`):**
  - **Announce federation and space first:** before the first publication of a dossier, explicitly tell the owner which federation and space/workspace will receive it. Never publish without an explicit session and space binding.
  - **Keep access `restricted`:** preserve `restricted` access on every publication; never widen artifact access automatically.
  - **No automatic send on a simple time-series render:** a simple temporal / time-series render never triggers an automatic publication or external send; publish only when persistence or sharing as an artifact is explicitly intended.
  - Report the stable URL (`stableUrl`), version URL (`versionUrl`), release id (`releaseId`), and artifact `digest` returned in `publish` by `h2a_focus_build_result` (along with canonical `documentDigest` from `h2a_focus_check`).
  - Use surface `artifacts_*` tools (`artifacts_list_versions`, `artifacts_revert`, `artifacts_delete` with human confirmation) or `h2a_focus_status` / `h2a_focus_get` when exposed by the bound surface to inspect release state and retrieve canonical sources.
- **Deliver both versions and R10 full-viewport proof (R2, R4, R10):** deliver the interactive Focus release with selectable option cards and the copyable answer line (`Réponse : D1 A · D2 B`), plus the static export for reading only. Capture Playwright **full-viewport screenshots** (`fullPage: false`, never element clips) at **`360`, `412`, and `1440` px** across light/dark and expanded/folded views, asserting `document.scrollingElement.scrollWidth <= window.innerWidth`, 2 equal-width cards per row in 9:16, visible legend, and zero clipped text or escaped cards before delivery.
- **Ask every question natively too (R3):** after delivery, ask each question through the host's native question tool, recommended option first and labelled as recommended, then record the answer through the Track writer in step 5.

### 4. Follow review threads and republish

- Inspect anchored block threads (and general threads anchored on the header `doc.ref`) via `artifact_comments_list_by_target`, `artifact_comments_list_thread_summaries`, and `artifact_comments_list_thread`.
- Human comments relayed to the owning session arrive through `h2a_send`.
- For each accepted revision: edit `dossier.json` while keeping anchor identity intact (R3/R4), re-validate with `h2a_focus_check` against the previous manifest, republish with `h2a_focus_submit_build` passing `publish: { previousManifest, expectedCurrentReleaseId }` (then await `h2a_focus_build_result`), then reply on each resolved thread with `artifact_comments_add` (for example `"Resolved in rev. n"`) before closing it with `artifact_comments_set_state` (`"closed"`).

### 5. Hand off decision recording to the single Track writer

- A page selection, card click, or copied **response line** never records a decision on its own.
- Once the owner gives an explicit choice (via the copied response line or the host's native question tool), hand off decision selection and the `rendered-view` release link to the single Track writer (`track decision select` / `track decision add-artifact` performed by the authorized Track writer). Never mutate `.track/` directly outside that writer.
- After the decision is recorded, republish the dossier with its recorded outcome if requested.
