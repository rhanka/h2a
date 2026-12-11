# Portable Focus decision dossiers

Every full decision dossier defaults to a Focus design-system HTML file. Deliver the file, not
a claude.ai artifact. The file runs directly from `file://`, without a server or network access.

```sh
h2a focus template -o dossier.json
# Replace the illustrative request, options, provenance and source hash.
h2a focus build dossier.json -o dossier.html
```

In a source checkout, after `npm ci` and `npm run build`, use the same arguments with
`node packages/h2a/dist/bin.js`. This always uses the checkout, never an installed binary.
`build` requires `-o` (or `--output`); validation failures leave existing output untouched.
Output cannot be the input file. `template` exports the complete editable example.

## Artifact publishing

`h2a focus build dossier.json -o fragment.html --target artifact` publishes
into a claude.ai artifact instead of a standalone file. The artifact host wraps
pages in its own document shell, so the artifact output is a fragment: the
`<title>` element, the `<style>` element and the body content, with no
doctype, `html`, `head` or `body` tags. The default `--target document`
output stays the full standalone document for `file://` use.

Content Security Policy is handled per target. The standalone document keeps
the offline CSP meta tag in `<head>`. The artifact fragment carries no CSP
meta tag (a meta tag in `<body>` is ignored): the artifact host owns the
policy. The payload records its target (`document` or `artifact`) so the
renderers branch on it.

Attachments behave per target too. The standalone document downloads original
bytes through a same-page download. The artifact viewer grants no download
permission, so the artifact rendering instead opens the original bytes in a
new tab through a data link, with a label that says so. The present-decision
skill requires opening the real output at 390 px and around 800 px inside the
artifact shell before publishing, with the phone layout at 390 px and no
sideways scroll. The DS figure supplies its viewport and controls. The glossary
is labelled “Glossaire”, folded by default, and the reading column follows the
design-system `lg` container.

## Pages publication

The build has two publication destinations, a closed domain resolved before
rendering: `standalone` (the default) and `pages`. `standalone` produces the
offline dossier above, with its CSP meta unchanged. `pages` (issue #795)
additionally produces the Pages publication document `publicationHtml`, which
is the same validated dossier without a document-level CSP meta: the Pages host
owns the effective policy through its HTTP response header, and browser
policies combine by intersection, so a second one could only narrow it.

The target is chosen by the validated publication path, never by a caller flag
and never by removing a tag from a built page: `h2a_focus_submit_build` selects
`pages` when, and only when, `publish` is requested, and the release ships the
Pages document as `index.html` next to `dossier.json`, `focus.manifest.json`
and `views.json`. A local dossier emitted by the same build keeps its own CSP
meta whatever the destination, and a failed publication never leaves an
unprotected page in its place: the local file is written first, and a release
document that still carries a document-level policy is refused before any
network call.

Publication stays `restricted`. The build path does not authenticate, authorize
nor isolate anyone, and it does not establish the deployed header: the exact
Pages response headers and the comment-agent origins are still owed by
Sentropic (ticket #795, ruling R2/R6) before any published page is activated.

## Contract and readability

Input is exactly `@sentropic/focus`'s closed `DecisionDossierDocument`, not the reference kit's
adoption-specific model. `focus-kit/dossier.schema.json` is an exact copy of the published schema
`@sentropic/focus/schemas/decision-dossier-document.v1`; rebuilding checks synchronization.
The shipped validator is bundled directly from the authoritative `@sentropic/focus/validate`
sources, with source and output hashes checked at prepack. It adds no package dependency or separate
validation implementation. The builder calls `assertDecisionDossierDocument`, resolves diagrams, then calls
`assertDecisionDossierForPresentation` before rendering. It uses the #358 readability rules unchanged:
literal owner quote, plain stakes, proportional total time, explicit self-contained questions,
2–4 short options with consequences, recommendation, no opaque undefined codes or nested choices.
The glossary is folded by default in both HTML renderers, but remains present in the DOM
and findable. Its native `details`/`summary` shows the title and term count; use the keyboard
or click to open it, then in-page search can find the terms and definitions. Each term has
an ID of `glossary-` followed by `encodeURIComponent(term)` (encode the full ID when building
a URL fragment). Following a term anchor opens the glossary, including on initial load.
Print CSS exposes all definitions in black on white, including with a dark screen theme,
without changing the screen's folded state. HTML hosts
must preserve `details`, `summary`, term IDs and the scoped `@media print` rule through
sanitization; printing uses the native `::details-content` pseudo-element in current browsers.
Markdown and terminal exports keep their glossary expanded: plain text has no portable
interactive folding mechanism. Definitions still count toward the reading budget, and
diagram labels and explanations also go through the readability gate.
Visible diagram-core names and link labels use the same gate, including when they differ from the
text fallback. Documents without the optional structured diagram field remain valid.
The template is illustrative, never evidence of a real owner request or review.

The gate checks structure and measurable readability. The present-decision self-audit still checks
authentic quotations, sourced claims, balanced alternatives, owner criteria and required reviews.
The builder does not attest comprehension or sign a decision. Source hashes remain opaque source
metadata; diagram expansion creates a rendered view, not a new attested source snapshot.

Cards prepare a local answer in memory. Closing/reloading clears it. No network, storage, Track
write or signature occurs. The owner communicates their choice for explicit recording through Track.
Every decision dossier includes a final “Votre réponse” recap. Question and option codes match
the visible cards and include each chosen option label: `D1 A — Fichier portable · D2 B — Page hébergée · D3 A — Fichier portable`. An unanswered question shows `—`; recommendations
never count as answers. “Copier” writes the current line to the clipboard. If access is unavailable
or denied, it selects the line and explains Ctrl+C / ⌘C. All dossier text allows mouse selection.
Authored question IDs such as `D2` and `D11` keep their numbers and gaps. Other IDs receive
unused sequential codes. A question title that already starts with its code keeps a single prefix.
Disabled `interactions` remain source metadata. Markdown fields display as safe plain text, preserving
line breaks; arbitrary markup, images and remote resources never execute.

## Diagram scenes

Decision dossiers carry at least one diagram. Author a diagram-core semantic
document in the section’s `scene` and supply `alt`, `syntax` and `source` for
the Focus envelope. Select a profile with `scene.profileRefs`. The Focus
schema reports a field-level error for the former `diagramType` field.

The DS accepts `generic@1`, `process@1`, `dataflow@1`, `erd@1`, `sequence@1`,
`state@1`, `generic@2` and `archimate@2`.
The architecture profiles can be combined and carry the DS
`diagram-presentation@2` (R7: non-empty `kicker` and `subtitle` on every zone
container, `kicker` and `body` on every card) and `ds-layout-hints@2` extensions.
`sequence@1` is used for actor-to-actor exchanges (`process@1` is refused for
both components and actor-to-actor flows), and `state@1` is used for lifecycles.
The Focus skill describes the section grammar. Existing ecosystem references
such as `ecosystem:overview` and supported Mermaid inputs go through the DS
source resolver. A supplied scene takes precedence and keeps its semantics.

## Portable and hosted rendering

Every build path (`h2a focus build`, the `h2a_focus_build` MCP tool and the
release bundle) draws each diagram at build time with `renderDossierDiagramSvg`
from `@sentropic/design-system-elements@0.21.0` (`./diagram-svg`, with
`@sentropic/diagram-canvas@0.30.0` and `@sentropic/diagram-core@0.19.0`, pinned
with their integrity in `packages/h2a/focus-kit/package-lock.json`). The Svelte
and Vue pages only display the embedded drawings: a narrow DS phone layout under
900 px, the wide layout from 900 px, the expanded drawing by default and the DS
folded drawing behind a `<details>` control. The SVGs resolve the DS theme
tokens of the page in light and dark mode. The page bundles no diagram engine.
`generic@1` scenes cannot carry `ds-layout-hints@2`, so the DS phone restack never
applies to them: their narrow view reuses the wide drawing scaled to the column.

The build refuses to produce a dossier, and names the section, when:

- a `generic@2` or `archimate@2` component scene falls back to a generic card:
  a card misses its authored r7 card type (anatomy `v1` 460 × 200 or `v2`
  352 × 154), icon, kicker or body, or every component is the same card with one
  icon and an empty body;
- the narrow view of such a scene is wider than 900 px, or is the wide drawing
  wider than 430 px (declare `ds-layout-hints@2` stage columns with more than
  two root zones so the DS stacks them);
- the DS refuses the scene, including `diagramGeometryDiagnostics` geometry
  violations (`card-outside-zone`, `zone-outside-viewbox`, `label-outside-viewbox`
  under the 412 px narrow check), `card-overflow` and `zone-overflow`
  (shorten the listed labels), R7 missing container `kicker`/`subtitle` text,
  the workflow family guard (a `process@1` workflow or Mermaid flowchart whose
  content describes components must be an architecture scene), and the
  actor-to-actor guard (a `process@1` actor exchange must use `sequence@1`).

The Node closure also calls `buildDossierViews` from the same DS package. A
release can carry the expanded and folded views in `views.json` alongside the
canonical dossier for the DS release reader.

The kit bundles the renderer, CSS and third-party notices. The shipped assets
work offline and the standalone policy blocks network connections.
Only renderer maintainers need the repo's Node 22+ toolchain:

```sh
npm --prefix packages/h2a/focus-kit ci
# After changing canonical Focus schema/validation, refresh the shared delivery copies:
npm run registry:sync -w @sentropic/focus
npm run vendor:focus
node scripts/build-focus-dossier.mjs
node scripts/build-focus-dossier.mjs --check
node --test packages/h2a/test/focus-build.test.js
npm --prefix packages/h2a/focus-kit exec -- playwright install chromium
node --test packages/h2a/focus-kit/test/browser.test.mjs
```

The source/hash manifest checks the committed asset at prepack; CI builds and checks the fixture plus
desktop/phone offline browser behavior. A rebuild stamps `rendererVersion` with the
`packages/h2a/package.json` version; `--check` verifies the hashes, not that stamp. Browser profiles, dossiers and state live in temporary dirs.

## H1 embedded evidence (dossier diagrams v3)

The explicit new template is selected with the freshly built checkout:

```sh
node packages/h2a/dist/bin.js focus template --evidence -o dossier.json
node packages/h2a/dist/bin.js focus build dossier.json -o dossier.html
```

This envelope declares `schemaVersion: 2`, independently of diagram-core's
`scene.schemaVersion`. Absence keeps historical v1; unknown versions refuse.
The v1 schema file/URN are unchanged. V2 adds required sources, citations,
evidence groups and annexes (arrays may be empty). Old validators refuse v2;
the TypeScript document union and registry entry 2.0 require a breaking Focus
release. This PR does not publish packages or reuse approval attestations.

Sources have a stable id, title, frozen origin (uri or repo/revision/path),
mediaType, encoding base64, data, original-byte SHA-256 and size. UTF-8 text
(including logs, YAML, JSON and diffs) and inert PNG/JPEG are accepted. Images
also require matching encoded dimensions and alt text. Other media refuse
explicitly. Origins are never read or fetched at opening. A digest proves byte
identity, not truth, provenance authenticity or approval. Text/markup stays inert.

Citations have id, sourceId, label and either an inclusive 1-based lines locator
or a whole-image locator with caption. CRLF is one separator, lone CR/LF are
separators, Unicode is decoded as strict UTF-8, BOM bytes are preserved and a
trailing separator adds a final empty line. Section/option citationRefs resolve
explicitly. Groups summarize a claim with citationRefs/sourceRefs. Annexes have
title, summary, typed text/code/table/reference blocks and backRefs; they start
collapsed and cannot contain questions/options or executable author content.
Graph/plan bindings await H3 rather than being invented in the H1 envelope.

Citation calls are small numbered anchors `[1]`. They lead to a final “Sources” bibliography:
number, citation title, source title, literal origin and line range (or image caption), and an
original-byte download link. They open no viewer or modal. The separate source catalogue keeps
full-source consultation and search available. Both themes use DS semantic tokens.

Summaries remain in the primary reading budget. Supporting source bytes and
annex details have a separately disclosed consultation estimate (six UTF-8
bytes per word, 180 words/minute), never a claim that all evidence takes two
minutes. Raw sources skip editorial acronym checks; titles, summaries and
supporting explanations do not. Authors/reviewers still ensure that material
risks, reservations and choices appear in the primary decision path.

The portable offers a source index, distant citation jumps, complete-source
cancellable search, at most 80 mounted lines, original-byte download and focus/
scroll return without remounting the canvas. Build failures preserve previous
output bytes: a same-directory temporary write is fsynced then renamed once.
Payload metadata fingerprints the extended envelope, renderer and validator
separately from the opaque source hash/cursor and comprehension evidence.
Markdown/terminal/static HTML retain the citation/source/annex index and identify
the portable renderer required for full consultation. Renderer assets are rebuilt
from Focus, with both schema versions indexed and hashed in the shipped manifest.

## Shared renderer boundary and blocked increments

| Surface | Preserved/shared capital | Delivery |
| --- | --- | --- |
| Semantic graph | diagram-core generic@1 identities, #368 scene and text fallback; engram guards definitions | Existing bounded h2a consumer retained |
| Layout/measurement | DS diagram-canvas ports/routes/labels/diagnostics and actual theme/font measurements | H2 blocked: diagram-core/diagram-canvas 0.1.0 both npm E404; DS2 reproducible hashed tarballs required |
| Controls/publication | DS renderer owns in-canvas case/event/before-after/group controls, hit/focus bounds, camera and atomic tuple publication | H3 blocked: H2 plus DS4/DS5 exports; no separate page toolbar qualifies |
| Dossier/build/evidence | Focus model, validation, reading order, sources/citations, portable packaging | H1 delivered independently; kit is retained, no retirement decision inferred |
| Business meaning | Consumer scenario membership, measurements, critical path and gains | sentropic S1/S2, outside this PR |

The H1 manifest declares embedded evidence capabilities only. CDN equivalence,
DS geometric qualification and linked explorer transitions are not advertised.
Numeric reactivity budgets/corpus hashes are frozen in
`focus-kit/test/fixtures/evidence-performance-policy.v1.json`. Qualification
records 30 fresh contexts per legacy/small/large artifact, 30 citation/search
cycles, doubled-line DOM checks and Linux memory for owned Chromium descendants.
The real corpus is a frozen, hashed inventory of repository sources grouped
without repeated synthetic padding; original/path/reference hashes remain in
its manifest. Browser functional tasks also cover 320/390/1440px widths.

## Informational reports

For documents without a decision, use the explicit [report contract](report-mode.md).
The build command is unchanged; the document declares `kind: "report"`.
