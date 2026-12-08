import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as portableValidator from '../focus-kit/validator.mjs'

// Contract invariant `focus.figure-presence`: a non-report dossier carries at least one figure.
// The ruling names `section.kind === 'table'`, but no such section kind exists in the closed
// schema (proven: the gate answers `unknown_node_kind`). The only schema-valid, rendered table
// figure is an annex block of kind `table` (Evidence.svelte renders it as <table>).
const kit = new URL('../focus-kit/', import.meta.url)
const template = () => JSON.parse(readFileSync(new URL('dossier.template.json', kit), 'utf8'))
const MESSAGE = "A Focus decision dossier needs at least one figure; add a 'table' or 'diagram' section (rule P13: figure type follows content)."

const tableOnly = () => {
  const doc = template()
  doc.sections = doc.sections.filter(section => section.kind !== 'diagram')
  // v1 is a closed schema: a zero-diagram figure needs the v2 evidence envelope.
  doc.schemaVersion = 2
  doc.sources = []
  doc.citations = []
  doc.evidenceGroups = []
  doc.annexes = [{
    id: 't-compare',
    title: 'Comparatif des options',
    summary: 'Comparatif du coût annuel des deux options retenues.',
    backRefs: [],
    blocks: [{
      kind: 'table',
      columns: ['Option', 'Coût annuel'],
      rows: [['Reprise interne', '12 400'], ['Prestataire', '31 000']],
    }],
  }]
  return doc
}

const proseOnly = () => {
  const doc = template()
  doc.sections = doc.sections.filter(section => section.kind !== 'diagram')
  return doc
}

const { buildFocusReleaseBundle } = await import('../dist/focus-build.js')

const refusal = (doc) => {
  try { buildFocusReleaseBundle(doc, { includeHtml: false }); return undefined }
  catch (error) { return error }
}

test('figure-presence case 1: a table-only decision dossier builds with no diagnostic', () => {
  const doc = tableOnly()
  assert.equal(portableValidator.validateFocusForPresentation(doc).ok, true, 'the fixture is schema-valid')
  const outcome = buildFocusReleaseBundle(doc, { includeArtifact: true })
  assert.equal(outcome.warnings.length, 0, 'P13 dossiers draw no warning')
  assert.ok(outcome.html.includes('data-focus-document'), 'the dossier renders')
  const payload = JSON.parse(outcome.html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.deepEqual(payload.diagrams, {}, 'zero diagrams is an empty drawing set, not a missing one')
  const manifest = JSON.parse(outcome.artifact.manifestJson)
  assert.deepEqual(manifest.derived, [], 'no derived views.json for an empty scene set')
  assert.equal(outcome.artifact.viewsJson, undefined, 'zero diagrams derives no views document')
  assert.doesNotMatch(JSON.stringify(manifest.anchors), /diagram/, 'no diagram anchor is declared')
})

test('figure-presence case 2: a diagram-only decision dossier still builds', () => {
  const doc = template()
  assert.equal(doc.sections.filter(section => section.kind === 'table').length, 0)
  const outcome = buildFocusReleaseBundle(doc, { includeArtifact: true })
  assert.equal(outcome.warnings.length, 0)
  assert.equal(Object.keys(JSON.parse(
    outcome.html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1],
  ).diagrams).length, 1)
})

test('figure-presence case 3: prose-only refuses with the blocking missing_figure_section code', () => {
  const error = refusal(proseOnly())
  assert.ok(error, 'the build is refused')
  assert.equal(error.code, 'missing_figure_section')
  assert.equal(error.message, MESSAGE)
})

test('figure-presence case 3bis: a table with no column and no row never passes as a figure', () => {
  const doc = tableOnly()
  doc.annexes[0].blocks[0] = { kind: 'table', columns: [], rows: [] }
  // The empty table is refused upstream: it can never stand in for a figure.
  assert.equal(portableValidator.validateFocusForPresentation(doc).ok, false)
  // And the build gate treats it as no figure at all: no column and no row means no rendered <table>.
  const error = refusal(doc)
  assert.ok(error, 'the build is refused: an empty table draws no <table>')
  assert.match(error.message, /invalid_evidence: A table needs columns/)
  assert.notEqual(error.code, 'missing_figure_section')
})

test('figure-presence case 4: a report stays exempt from the figure minimum', () => {
  const doc = JSON.parse(readFileSync(new URL('../../focus/tests/fixtures/benchmark-report.json', import.meta.url), 'utf8'))
  assert.equal(doc.kind, 'report')
  assert.equal(doc.sections.filter(section => section.kind === 'diagram' || section.kind === 'table').length, 0)
  const outcome = buildFocusReleaseBundle(doc)
  assert.ok(outcome.html.includes('data-focus-document'))
})

test('figure-presence case 5: a table does not shield an invalid diagram', () => {
  // A gate already on main: generic@2 components drawn without the sentropic:diagram-presentation
  // anatomy fall back to plain generic cards, which gate 1 refuses.
  const doc = tableOnly()
  const generic2 = JSON.parse(readFileSync(new URL('../focus-kit/test/fixtures/ds-profiles.sections.json', import.meta.url), 'utf8'))
    .find(section => section.id === 'generic2-diagram')
  generic2.scene.extensions = generic2.scene.extensions
    .filter(extension => extension.namespace !== 'sentropic:diagram-presentation')
  const error = refusal({
    ...doc,
    sections: [{ ...template().sections.find(section => section.kind === 'diagram'), ...generic2 }, ...doc.sections],
  })
  assert.ok(error, 'the invalid diagram is refused even with a table present')
  // Strict equality on the diagram gate: the table must not shield it, and no other code stands in.
  assert.equal(error.code, 'diagram-generic-card')
})
