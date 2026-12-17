# @sentropic/focus

A **focused-session document runtime** — the read-only **FocusSnapshot** render-core for a
*Focus*: a focused working session on a subject, rendered as a renderable, multi-surface document
to orient/steer it (decide being one modality among orient / amend / comment). See
`spec/SPEC_VOL_FOCUS.md`.

Decision presentation now requires the [readability gate](READABILITY.md): a literal
owner request, plain stakes, short explicit questions/options, a recommendation,
reading estimates and a visible glossary for codes. Public renderers refuse before
host hooks run. `@sentropic/focus/validate` exports
`validateDecisionDossierForPresentation` and `assertDecisionDossierForPresentation`.
The schema additions are optional, and `validateDecisionDossierDocument` still
accepts historical data. Legacy Track projections cannot be presented until they
supply this information; Focus never invents an owner request to pass the gate.

This package is **private** (`"private": true`) and **app-local-first**: it is not yet published.
It is extracted to `@sentropic/focus` on npm only once a real external consumer wires it
(repo real-consumption rule).

## Decision composition v1

`composeDecisionDossier(document, frame?)` projects a validated decision dossier
into a `Composition` in reading order. The default diagram frame is `column-992`.
The release bundle stores this projection as `composition.json`. Each block
points back to a dossier section. The projection declares no split points,
so consumers must keep each block intact.

Import `validateComposition` and `FOCUS_COMPOSITION_PIN` from `@sentropic/focus`.
The validator checks the closed structure. The frozen pin identifies
`focus-composition/1` and supplies the SHA-256 digest of the canonical JSON
Schema. The schema is available at `@sentropic/focus/schemas/focus-composition.v1`.
The build regenerates the schema and pin together from
`scripts/build-composition.mjs`. Contract changes require a new version.

## Scope — Focus-M1 L1 (`feat/focus-render-core`)

- The **concrete `DecisionDossierDocument` model** — the decision-dossier is the *first* focus
  type, not a generic Focus platform. Node families: `prose`, `question` (q + recommended
  answer/préco + validation state), `optionSet`/`option` (accept|reject|comment annotation),
  `outcome` (modality-tagged), `amendmentTrace`, `diagram`. Every node has a stable id + a
  `targetRef`.
- The **three deterministic renderers**: `renderTerminal`, `renderMd`, `renderHtml` — **HTML is
  mandatory**. Each takes a document and returns a `string`.
- A local **`DecisionDossierView`-shaped fixture type** + `toDecisionDossierDocument(view)` mapper.
  L2 (`feat/focus-track-read`) rebinds the same mapper to the real `@sentropic/track/read`.

This is the **read-only FocusSnapshot** split: affordances render as **disabled metadata only**
(no live commands). Live drivers (`FocusLiveSession`) are deferred to later lots.

## Decision dossier v2.1

Set numeric `schemaVersion` to `2.1` for the closed v2.1 decision schema. Register
the packaged v2.0 and v2 schemas with your JSON Schema validator to resolve its
references locally. A figure is optional in v2.1. Diagrams accept inline source
or a source reference. The v2.1 schema omits opaque embedded scenes to keep
objects closed, and reserves component sections for the closed F1-H2 contract.
The gate returns `component_not_supported` when a v2.1 section uses that kind.

The existing `focus-dossier/1` manifest records the revision in
`document.schemaId` as `urn:sentropic:focus:DecisionDossierDocument:2.1.0`.

## Injection + sanitize hooks (no bundled markdown/diagram engine)

Markdown is rendered by **injection**: the HTML renderer takes a host-supplied
`renderMarkdown(md) => string` hook (the package carries **no `marked`** dependency and **no
mdast/rehype core**). HTML is sanitized via a host-supplied `sanitizeHtml(html) => string` hook —
the renderer core owns structure only; hosts own sanitization and styling. The MD renderer emits
prose markdown verbatim by default, with an optional `renderMarkdown` hook for normalization.

**Diagrams = fenced fallback only** (no diagram adapter): a ` ```mermaid ` block in MD, a `<pre>`
in HTML, indented text in the terminal.

## Usage

```ts
import {
  toDecisionDossierDocument,
  renderTerminal,
  renderMd,
  renderHtml,
} from "@sentropic/focus";

const doc = toDecisionDossierDocument(view); // view = DecisionDossierView fixture (L1) / track read (L2)

const text = renderTerminal(doc);
const md = renderMd(doc);
const html = renderHtml(doc, {
  renderMarkdown: (md) => marked.parse(md), // host supplies marked
  sanitizeHtml: (html) => DOMPurify.sanitize(html), // host supplies the sanitizer
});
```

Portable HTML builds and `renderHtml` also accept `--theme-css <path>` / `themeCss` (validated offline CSS up to 256 KiB; no `@import`, external `url(...)`, or external `image-set()`/`image()`/`cross-fade()`/`src()`) and `--theme-id <id>` / `themeId` (sets `data-theme="<id>"` on the page root). Portable DS builds also emit `<style data-focus-theme-bridge>` before `<style data-focus-theme>` so root `--st-*` tokens inherit into `[data-st-theme]` wrappers.

## Build / checks

```
make typecheck-focus
make test-focus
make build-focus
make pack-focus
```
