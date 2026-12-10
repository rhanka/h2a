import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as portableValidator from '../focus-kit/validator.mjs'

// Contract invariant `focus.illustration-presence`: a non-report dossier carries at least one figure.
// The ruling names `section.kind === 'table'`, but no such section kind exists in the closed
// schema (proven: the gate answers `unknown_node_kind`, with a redirect hint to the canonical
// carrier). The only schema-valid, rendered table figure is an annex block of kind `table`
// (Evidence.svelte renders it as <table>), and it satisfies P13 under `schemaVersion: 2` only:
// v1 has no `annexes` envelope, so a v1 dossier must carry a `diagram` section.
const kit = new URL('../focus-kit/', import.meta.url)
const template = () => JSON.parse(readFileSync(new URL('dossier.template.json', kit), 'utf8'))
const MESSAGE = "A Focus decision dossier needs at least one illustration; add a 'diagram' section, or in schemaVersion 2 an 'image' section referencing a valid sources[] entry or an annex 'table' block under annexes[].blocks[]."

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

// v1 is the implicit legacy shape: no `schemaVersion`, hence no `annexes` envelope either.
const proseOnlyV1 = () => {
  const doc = proseOnly()
  assert.equal(doc.schemaVersion, undefined, 'the v1 fixture carries no explicit schemaVersion')
  assert.equal('annexes' in doc, false, 'v1 has no annexes envelope')
  return doc
}

// One embedded one-pixel PNG and the section that references it: the only qualifying illustration
// outside a diagram. The payload is synthetic, so no fixture here carries a binary asset.
const IMAGE_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPioAAAAASUVORK5CYII=',
  'base64',
)
const IMAGE_SOURCE = {
  id: 'capture-a',
  title: 'Capture factice',
  origin: { uri: 'urn:fixture:capture-a' },
  mediaType: 'image/png',
  encoding: 'base64',
  data: IMAGE_BYTES.toString('base64'),
  sha256: createHash('sha256').update(IMAGE_BYTES).digest('hex'),
  size: IMAGE_BYTES.length,
  width: 1,
  height: 1,
  alt: 'Capture factice',
}
const IMAGE_SECTION = {
  kind: 'image',
  id: 'schema-change',
  sourceId: 'capture-a',
  alt: 'Écran de validation factice',
  caption: "L'écran de validation factice après la migration.",
}

const { buildFocusReleaseBundle } = await import('../dist/focus-build.js')

const refusal = (doc) => {
  try { buildFocusReleaseBundle(doc, { includeHtml: false }); return undefined }
  catch (error) { return error }
}

test('figure-presence case 1: a v2 decision dossier illustrated only by an annex table needs no image section', () => {
  const doc = tableOnly()
  // 0 diagrams, 1 annex table block, and the v2 envelope that carries it. A rendered annex
  // table is itself an illustration, so a table-only dossier builds without any image section;
  // the image section below is then admitted on the same dossier as a second carrier.
  assert.equal(doc.schemaVersion, 2, 'the annex carrier requires schemaVersion 2')
  assert.equal(doc.sections.filter(section => section.kind === 'diagram').length, 0, 'zero diagrams')
  assert.equal(doc.annexes.flatMap(annex => annex.blocks).filter(block => block.kind === 'table').length, 1, 'one annex table')
  assert.notEqual(doc.kind, 'report', 'the exemption does not apply: this is a decision dossier')
  assert.equal(portableValidator.validateFocusForPresentation(doc).ok, true, 'a table alone is an illustration')
  assert.equal(refusal(doc), undefined, 'a table alone builds: no missing_illustration refusal')
  const illustrated = { ...doc, sections: [...doc.sections, IMAGE_SECTION], sources: [IMAGE_SOURCE] }
  assert.equal(portableValidator.validateFocusForPresentation(illustrated).ok, true, 'the image section rescues it')
  const outcome = buildFocusReleaseBundle(illustrated, { includeArtifact: true })
  assert.equal(outcome.warnings.length, 0, 'an illustrated dossier draws no warning')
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

test('figure-presence case 3: prose-only refuses with the blocking missing_illustration code', () => {
  const error = refusal(proseOnly())
  assert.ok(error, 'the build is refused')
  assert.equal(error.code, 'missing_illustration')
  assert.equal(error.message, MESSAGE)
  // The portable validator carries the same rule, so both surfaces refuse for the same reason.
  const portable = portableValidator.validateFocusForPresentation(proseOnly())
  assert.equal(portable.ok, false, 'the portable validator refuses too')
  assert.equal(portable.issues[0].code, 'missing_illustration')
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
  assert.notEqual(error.code, 'missing_illustration')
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
    sources: [IMAGE_SOURCE],
    sections: [{ ...template().sections.find(section => section.kind === 'diagram'), ...generic2 }, ...doc.sections, IMAGE_SECTION],
  })
  assert.ok(error, 'the invalid diagram is refused even in an illustrated dossier')
  // Strict equality on the diagram gate: the illustration must not shield it, no other code stands in.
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
  // And the build gate refuses on the same code, hint included, rather than on a missing figure.
  const error = refusal(doc)
  assert.ok(error, 'the build is refused')
  assert.match(error.message, /unknown_node_kind: unknown section kind "table"; a table is an annex block/)
  assert.match(error.message, /annexes\[\]\.blocks\[\]/)
})

test('figure-presence case 7: a v1 prose-only dossier refuses on missing_illustration', () => {
  // No annexes envelope in v1 means the only figure carrier is a `diagram` section, so
  // focus.illustration-presence reduces structurally to "at least one diagram" and never to a table.
  const doc = proseOnlyV1()
  // The rule lives in the shared validator, so the portable gate refuses exactly as the build does:
  // one invariant, one verdict, whoever asks.
  const portable = portableValidator.validateFocusForPresentation(doc)
  assert.equal(portable.ok, false, 'the portable validator refuses the same dossier')
  assert.equal(portable.issues[0].code, 'missing_illustration', 'with the same blocking code')
  assert.equal(portable.issues[0].message, MESSAGE, 'and the same message')
  const error = refusal(doc)
  assert.ok(error, 'the build is refused')
  assert.equal(error.code, 'missing_illustration')
  assert.equal(error.message, MESSAGE)
  assert.match(error.message, /add a 'diagram' section, or in schemaVersion 2/)
})
