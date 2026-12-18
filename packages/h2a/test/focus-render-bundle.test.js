import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { baseDigest } from '@sentropic/focus/editing'
import { buildFocusReleaseBundle, readFocusTemplateJson } from '../dist/focus-build.js'
import { drawDiagram } from '../focus-kit/diagram-views.mjs'

const asset = name => readFileSync(new URL('../focus-kit/' + name, import.meta.url), 'utf8')
const fixture = name => JSON.parse(asset('test/fixtures/renderer-parity/' + name + '.json'))
const sha = text => createHash('sha256').update(text).digest('hex')

// Freeze the pre-extraction payload order and bytes against the prepared corpus.
// Read the kit's own version and fingerprints so a release bump needs no new golden files.
function beforeExtraction(document, documentDigest, drawing, renderer, mode) {
  const stem = renderer === 'vue' ? 'renderer-vue' : 'renderer'
  const template = asset(stem + '.html')
  const { increment, formats, capabilities, rendererVersion, validatorVersion } = JSON.parse(asset(stem + '-manifest.json'))
  const build = {
    increment, formats, capabilities, rendererVersion, validatorVersion, documentDigest,
    envelopeSha256: sha(JSON.stringify(document)), rendererSha256: sha(template), validatorSha256: sha(asset('validator.mjs')),
  }
  const payload = JSON.stringify({ document, diagrams: { ecosystem: drawing }, build, target: 'document', mode })
    .replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
  return template.replace('<!--FOCUS_TITLE-->', document.title)
    .replace('<!--FOCUS_PAYLOAD-->', () => `<script type="application/json" data-focus-document>${payload}</script>`)
}

test('FOCUS_RENDER_BUNDLE_V1_CARRIES_GATED_DOCUMENT_AND_HTML_BYTES_UNCHANGED', () => {
  for (const name of ['decision', 'report', 'evidence']) {
    const input = fixture(name + '.input'), prepared = fixture(name + '.prepared')
    const documentDigest = baseDigest(input)
    const { drawing, entry } = drawDiagram(prepared.sections.find(section => section.kind === 'diagram'))
    for (const renderer of ['svelte', 'vue']) {
      const mode = renderer === 'vue' ? (name === 'report' ? 'report' : 'decision') : undefined
      const result = buildFocusReleaseBundle(input, { renderer, mode })
      const before = Buffer.from(beforeExtraction(prepared, documentDigest, drawing, renderer, mode))
      assert.ok(before.equals(Buffer.from(result.html)), `${renderer} ${name} HTML bytes changed`)
      assert.equal(result.htmlBytes, before.length)
      const bundle = result.renderBundle
      assert.equal(bundle?.contract, 'focus-render/1')
      assert.deepEqual(bundle.document, prepared)
      assert.equal(bundle.documentDigest, documentDigest)
      assert.deepEqual(bundle.build, JSON.parse(result.html.match(/data-focus-document>([\s\S]*?)<\/script>/)[1]).build)
      assert.deepEqual(bundle.warnings, result.warnings)
      assert.equal(bundle.theme.tokens['--st-semantic-text-primary'], '#0f172a')
      assert.match(bundle.theme.fontFamily, /system-ui/)
      const { semantic, variants } = bundle.diagrams.ecosystem
      assert.deepEqual(semantic, entry.scene)
      assert.deepEqual(variants.wide.view, entry.views)
      for (const frame of ['narrow', 'wide']) {
        assert.equal(variants[frame].frame, frame)
        assert.deepEqual(variants[frame].svg, drawing[frame])
        assert.equal(variants[frame].conformance, 'passed')
      }
    }
  }
})

test('artifact-only builds retain the canonical digest, resolved scene, host labels and root theme', () => {
  const input = fixture('decision.input')
  const diagram = input.sections.find(section => section.kind === 'diagram')
  delete diagram.scene
  diagram.source = 'flowchart LR\na["Préparer"]\nb["Vérifier"]\nc["Corriger"]\nd["Publier"]\na -->|puis| b\nb -->|puis| c\nc -->|puis| d'
  const { renderBundle, artifact, html } = buildFocusReleaseBundle(input, {
    includeHtml: false, includeArtifact: true, labels: { requestHeading: '  Jardin  ' }, themeId: 'garden',
    themeCss: '[data-theme="garden"] { --st-semantic-text-primary: #113322; --st-font-sans: Verdana, sans-serif; }' +
      '.card { --st-semantic-text-primary: #000; }',
  })
  assert.equal(html, undefined)
  assert.equal(renderBundle.documentDigest, baseDigest(input))
  assert.equal(renderBundle.build.documentDigest, artifact.documentDigest)
  assert.equal(renderBundle.build.rendererSha256, sha(asset('renderer.html')))
  assert.deepEqual(renderBundle.document.sections.find(s => s.kind === 'diagram').scene.profileRefs, ['process@1'])
  const { semantic, variants } = renderBundle.diagrams[diagram.id]
  assert.deepEqual(JSON.parse(artifact.viewsJson).diagrams[diagram.id], { scene: semantic, views: variants.wide.view })
  assert.deepEqual(renderBundle.labels, { requestHeading: 'Jardin' })
  assert.equal(renderBundle.theme.tokens['--st-semantic-text-primary'], '#113322')
  assert.equal(renderBundle.theme.fontFamily, 'Verdana, sans-serif')
  const text = buildFocusReleaseBundle(readFocusTemplateJson('dossier'), { includeHtml: false })
  assert.deepEqual(Object.keys(text.renderBundle.diagrams), [])
  assert.equal(text.renderBundle.build.rendererSha256, sha(asset('renderer.html')))
})
