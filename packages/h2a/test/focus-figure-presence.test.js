import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ecosystemDiagram, withEcosystemDiagram } from '../focus-kit/test/diagram-fixtures.mjs'
import * as portableValidator from '../focus-kit/validator.mjs'

const kit = new URL('../focus-kit/', import.meta.url)
const template = () => JSON.parse(readFileSync(new URL('dossier.template.json', kit), 'utf8'))

const tableOnly = () => {
  const doc = template()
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

// v1 is the implicit legacy shape: no `schemaVersion`, hence no `annexes` envelope either.
const proseOnlyV1 = () => {
  const doc = template()
  assert.equal(doc.schemaVersion, undefined, 'the v1 fixture carries no explicit schemaVersion')
  assert.equal('annexes' in doc, false, 'v1 has no annexes envelope')
  return doc
}

const { buildFocusReleaseBundle } = await import('../dist/focus-build.js')

const refusal = (doc) => {
  try { buildFocusReleaseBundle(doc, { includeHtml: false }); return undefined }
  catch (error) { return error }
}

test('figure-presence case 1: a table-only v2 decision dossier builds with no diagnostic', () => {
  const doc = tableOnly()
  assert.equal(doc.schemaVersion, 2, 'the annex carrier requires schemaVersion 2')
  assert.equal(doc.sections.filter(section => section.kind === 'diagram').length, 0, 'zero diagrams')
  assert.equal(doc.annexes.flatMap(annex => annex.blocks).filter(block => block.kind === 'table').length, 1, 'one annex table')
  assert.equal(portableValidator.validateFocusForPresentation(doc).ok, true, 'the fixture is schema-valid')
  const outcome = buildFocusReleaseBundle(doc, { includeArtifact: true })
  assert.equal(outcome.warnings.length, 0)
  assert.ok(outcome.html.includes('data-focus-document'), 'the dossier renders')
  const payload = JSON.parse(outcome.html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.deepEqual(payload.diagrams, {}, 'zero diagrams is an empty drawing set, not a missing one')
  const manifest = JSON.parse(outcome.artifact.manifestJson)
  assert.deepEqual(manifest.derived.map(file => file.path), ['composition.json'], 'no views for an empty scene set')
  const pages = JSON.parse(outcome.artifact.compositionJson).pages
  assert.deepEqual(pages.at(-1).blocks.at(-1), { sectionId: doc.sections.at(-1).id, ...doc.annexes[0].blocks[0] })
  assert.equal(outcome.artifact.viewsJson, undefined, 'zero diagrams derives no views document')
  assert.doesNotMatch(JSON.stringify(manifest.anchors), /diagram/, 'no diagram anchor is declared')
})

test('figure-presence case 2: a diagram-only decision dossier still builds', () => {
  const doc = withEcosystemDiagram(template())
  assert.equal(doc.sections.filter(section => section.kind === 'table').length, 0)
  const outcome = buildFocusReleaseBundle(doc, { includeArtifact: true })
  assert.equal(outcome.warnings.length, 0)
  assert.equal(Object.keys(JSON.parse(
    outcome.html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1],
  ).diagrams).length, 1)
})

test('a v2 decision dossier with prose, questions and options builds and validates without figures', () => {
  const doc = { ...tableOnly(), annexes: [] }
  for (const kind of ['prose', 'question', 'optionSet']) {
    assert.ok(doc.sections.some(section => section.kind === kind), `fixture includes ${kind}`)
  }
  const outcome = buildFocusReleaseBundle(doc)
  assert.equal(outcome.warnings.length, 0)
  assert.ok(outcome.html.includes('data-focus-document'))
  const portable = portableValidator.validateFocusForPresentation(doc)
  assert.equal(portable.ok, true, JSON.stringify(portable.ok ? [] : portable.issues))
})

test('an annex table still requires columns and rows', () => {
  const doc = tableOnly()
  doc.annexes[0].blocks[0] = { kind: 'table', columns: [], rows: [] }
  assert.equal(portableValidator.validateFocusForPresentation(doc).ok, false)
  const error = refusal(doc)
  assert.ok(error, 'the build is refused: an empty table draws no <table>')
  assert.match(error.message, /invalid_evidence: A table needs columns/)
})

test('a figureless report still builds', () => {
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
    sections: [{ ...ecosystemDiagram(), ...generic2 }, ...doc.sections],
  })
  assert.ok(error, 'the invalid diagram is refused even with a table present')
  // Strict equality on the diagram gate: the table must not shield it, and no other code stands in.
  assert.equal(error.code, 'diagram-generic-card')
})

test('figure-presence case 6: a section-level table is refused with a redirect hint to annexes[].blocks[]', () => {
  // The trap: an author writes what the ruling named literally, `{ kind: 'table' }` in `sections[]`.
  // The closed schema has no such kind, so it stays a blocking refusal — but the diagnostic must
  // name the canonical carrier so a self-correcting author lands on v2 annexes in one pass.
  const doc = tableOnly()
  doc.annexes = []
  doc.sections = [...doc.sections, { kind: 'table', id: 't-trap', targetRef: 't-trap' }]
  const checked = portableValidator.validateFocusForPresentation(doc)
  assert.equal(checked.ok, false, 'the section-level table never validates')
  const issue = checked.issues.find(candidate => candidate.code === 'unknown_node_kind')
  assert.ok(issue, 'unknown_node_kind is the blocking code')
  assert.equal(issue.path, `$.sections[${doc.sections.length - 1}].kind`)
  assert.match(issue.message, /annexes\[\]\.blocks\[\]/, 'the hint names the canonical carrier')
  assert.match(issue.message, /schemaVersion: 2/, 'the hint names the schema version that carries it')
  const error = refusal(doc)
  assert.ok(error, 'the build is refused')
  assert.match(error.message, /unknown_node_kind: unknown section kind "table"; a table is an annex block/)
  assert.match(error.message, /annexes\[\]\.blocks\[\]/)
})

test('a v1 decision dossier builds and validates without figures', () => {
  const doc = proseOnlyV1()
  const portable = portableValidator.validateFocusForPresentation(doc)
  assert.equal(portable.ok, true, JSON.stringify(portable.ok ? [] : portable.issues))
  assert.equal(buildFocusReleaseBundle(doc).warnings.length, 0)
})
