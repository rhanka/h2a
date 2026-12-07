---
name: decision-dossier
description: Author, validate, preview, publish and review Focus decision dossiers and informational reports using MCP tools only. Defers effort sizing to present-decision, imports Focus writing rules byte-for-byte, and hands decision recording to the single Track writer.
---

# Decision Dossier

## When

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
- **R5 — Focus publication with DS diagrams, selectable options and commentable anchored blocks.** A dossier published as an artifact must be a Focus publication (`h2a_focus_publish` / `h2a_focus_submit_build` with `publish`) with DS diagrams, selectable options and COMMENTABLE anchored blocks — never a hand-made artifact page.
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
- Put the first diagram before the first question. Place it first in `sections`
  or immediately after a single opening prose section.
- Show components, architecture or deployment with `archimate@2` or
  `generic@2`. Use `sequence@1` for actor-to-actor exchanges, `state@1` for
  lifecycles, `erd@1` for data models, and `process@1` only for supplementary
  step workflows (never for components or actor-to-actor exchanges). Focus
  refuses a decision dossier with a `process@1` diagram unless the dossier also
  shows architecture.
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
- Use `generic@1` for nodes and explicit containers. A `contains` relation
  uses `parent` and `child`, and a `link` uses `source` and `target`.
  Use `sequence@1` for actor-to-actor exchanges, `state@1` for lifecycles,
  `process@1` for step workflows, `erd@1` for tables and relationships, and
  `generic@2` or `archimate@2` for architecture. The architecture profiles can
  be combined and support `diagram-presentation@2` (non-empty `kicker` and
  `subtitle` on every zone, `kicker` and `body` on every card) and
  `ds-layout-hints@2` document extensions.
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

#### Diagram profile table (`@sentropic/design-system-elements@0.21.0`)

| Profile (`scene.profileRefs`) | Status | Use for | Rules |
| --- | --- | --- | --- |
| `generic@2` / `archimate@2` | **AVAILABLE** | Architecture, components, zones, deployment | R6 card `origin {repo, path}` (repo & package on every card); R7 non-empty `kicker` + `subtitle` on every zone and `kicker` + `body` on every card. |
| `sequence@1` | **AVAILABLE** | Actor-to-actor exchanges, lifelines, sync/async/return messages, activations, alt/loop frames | Required for every actor-to-actor exchange. |
| `state@1` | **AVAILABLE** | Lifecycle / finite-state machines (`initial`, `normal`, `final`, `composite` states, guarded transitions) | Preferred for state/lifecycle transitions. |
| `erd@1` | **AVAILABLE** | Entity-relationship / data models (tables, PK/FK fields, cardinalities) | Accepts `erd@1` scenes or Mermaid `erDiagram`. |
| `process@1` | **AVAILABLE (step workflows only)** | Sequential workflow steps performed by actors | **FORBIDDEN** for components (use `generic@2`/`archimate@2`) and **FORBIDDEN** for actor-to-actor exchanges (use `sequence@1`). Requires an architecture diagram in the same dossier. |
| `dataflow@1` | **AVAILABLE** | Data-flow pipelines | Pipeline stages and data streams. |
| `generic@1` | **AVAILABLE (legacy)** | Ecosystem macros (`ecosystem:overview`) and simple node/container graphs | No presentation/layout extensions. |

#### R7-compliant `generic@2` scene example (kicker + subtitle on every zone, repo/package on every card)

```json
{
  "documentId": "document:r7-example",
  "schemaVersion": { "major": 1, "minor": 1 },
  "revision": 0,
  "profileRefs": ["generic@2"],
  "typeDefinitions": {},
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
  "ports": {},
  "resources": {},
  "extensions": [
    {
      "namespace": "sentropic:diagram-presentation",
      "schemaVersion": "2",
      "scope": { "kind": "document" },
      "validation": "validated",
      "contentHash": "fnv1a64:ec00898368d77936",
      "source": "{\"anatomy\":\"v1\",\"entities\":{\"entity:client\":{\"text\":{\"kicker\":\"Zone\",\"title\":\"Client\",\"subtitle\":\"Poste utilisateur\"}},\"entity:plateforme\":{\"text\":{\"kicker\":\"Zone\",\"title\":\"Plateforme\",\"subtitle\":\"Services centraux\"}},\"entity:stockage\":{\"text\":{\"kicker\":\"Zone\",\"title\":\"Stockage\",\"subtitle\":\"Persistance locale\"}},\"entity:ui\":{\"anatomy\":\"v1\",\"icon\":\"web\",\"text\":{\"kicker\":\"Interface\",\"title\":\"Navigateur\",\"body\":\"Affiche le dossier\",\"footer\":\"sentropic · ui\"}},\"entity:api\":{\"anatomy\":\"v1\",\"icon\":\"api\",\"text\":{\"kicker\":\"Composant\",\"title\":\"Passerelle\",\"body\":\"Route les appels\",\"footer\":\"h2a · packages/h2a\"}},\"entity:db\":{\"anatomy\":\"v1\",\"icon\":\"db\",\"text\":{\"kicker\":\"Données\",\"title\":\"Registre\",\"body\":\"Stocke les révisions\",\"footer\":\"track · packages/track\"}}}}"
    },
    {
      "namespace": "sentropic:ds-layout-hints",
      "schemaVersion": "2",
      "scope": { "kind": "document" },
      "validation": "validated",
      "contentHash": "fnv1a64:b3928514ba5b1826",
      "source": "{\"vocabulary\":\"ds-layout-hints@2\",\"mode\":\"stage-columns\",\"grids\":{\"root\":{\"stage_columns\":[\"client\",\"plateforme\",\"stockage\"],\"transverse_bands\":[{\"id\":\"tier\",\"items\":[\"entity:client\",\"entity:plateforme\",\"entity:stockage\"]}],\"cells\":{\"entity:client\":{\"column\":\"client\"},\"entity:plateforme\":{\"column\":\"plateforme\"},\"entity:stockage\":{\"column\":\"stockage\"}}}}}"
    }
  ]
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
- **Deliver both versions (R2, R4):** the interactive Focus release or live shell with selectable option cards and the copyable answer line (`Réponse : D1 A · D2 B`), plus the static export for reading only. Inspect every diagram zoomed at 412 px width in addition to the overview before delivery; clipped text or a card escaping its zone in narrow view blocks delivery.
- **Ask every question natively too (R3):** after delivery, ask each question through the host's native question tool, recommended option first and labelled as recommended, then record the answer through the Track writer in step 5.

### 4. Follow review threads and republish

- Inspect anchored block threads (and general threads anchored on the header `doc.ref`) via `artifact_comments_list_by_target`, `artifact_comments_list_thread_summaries`, and `artifact_comments_list_thread`.
- Human comments relayed to the owning session arrive through `h2a_send`.
- For each accepted revision: edit `dossier.json` while keeping anchor identity intact (R3/R4), re-validate with `h2a_focus_check` against the previous manifest, republish with `h2a_focus_submit_build` passing `publish: { previousManifest, expectedCurrentReleaseId }` (then await `h2a_focus_build_result`), then reply on each resolved thread with `artifact_comments_add` (for example `"Resolved in rev. n"`) before closing it with `artifact_comments_set_state` (`"closed"`).

### 5. Hand off decision recording to the single Track writer

- A page selection, card click, or copied **response line** never records a decision on its own.
- Once the owner gives an explicit choice (via the copied response line or the host's native question tool), hand off decision selection and the `rendered-view` release link to the single Track writer (`track decision select` / `track decision add-artifact` performed by the authorized Track writer). Never mutate `.track/` directly outside that writer.
- After the decision is recorded, republish the dossier with its recorded outcome if requested.
