import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateDecisionDossierForPresentation } from '@sentropic/focus/validate'
import { evidenceFixture } from '../focus-kit/test/evidence-fixtures.mjs'
import * as portableValidator from '../focus-kit/validator.mjs'

const kit = fileURLToPath(new URL('../focus-kit/', import.meta.url))
const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const withoutScripts = html => html.replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/gi, '$1</script>')
const fixture = () => JSON.parse(readFileSync(join(kit, 'dossier.template.json'), 'utf8'))
const isolated = (fn) => {
  const root = mkdtempSync(join(tmpdir(), 'focus-build-'))
  try { return fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const run = (root, ...args) => spawnSync(process.execPath, [bin, 'focus', ...args], {
  cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root,
    XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, 'store') },
})


test('Focus, the portable kit and the Track copy apply the same prose profiles', async () => {
  const core = await import('@sentropic/focus/validate')
  const track = await import('../../track/src/focus-vendor/validation/index.js')
  const doc = fixture()
  const gate = (input, options) => {
    const expected = core.validateFocusForPresentation(input, options)
    for (const copy of [portableValidator, track]) {
      assert.deepEqual(copy.validateFocusForPresentation(input, options), expected)
    }
    return expected
  }
  doc.sections[0].markdown = '## Fiches\n\n**Observation.** Le corpus contient 1 705 fiches. Le tri en classe 126 comme vides.\n\n- Vérifier les 82 copies.\n- Estimer le coût du navigateur.'
  assert.equal(gate(doc).ok, true)
  doc.sections[0].markdown = Array(21).fill('mot').join(' ') + '.'
  assert.equal(gate(doc).issues[0].code, 'sentence_word_limit')
  assert.equal(gate(doc, { proseLimits: { body: { maxSentenceWords: 21 } } }).ok, true)
})

test('builds an explicit benchmark report and preserves output on report gate failures', () => isolated(root => {
  const doc = JSON.parse(readFileSync(new URL('../../focus/tests/fixtures/benchmark-report.json', import.meta.url), 'utf8'))
  const input = join(root, 'report.json'), output = join(root, 'report.html')
  writeFileSync(input, JSON.stringify(doc))
  const built = run(root, 'build', input, '-o', output)
  assert.equal(built.status, 0, built.stderr)
  const html = readFileSync(output, 'utf8')
  const payload = JSON.parse(html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.deepEqual(payload.document, doc)
  assert.ok(payload.build.capabilities.includes('report'))
  assert.equal(portableValidator.validateFocusForPresentation(doc).ok, true)
  assert.equal(portableValidator.validateDecisionDossierForPresentation(doc).ok, false, 'N3 decision-only profile still refuses reports')
  assert.equal(Buffer.compare(readFileSync(join(kit, 'report.schema.json')), readFileSync(join(kit, '../../focus/schemas/report-document.v1.schema.json'))), 0)
  for (const change of [d => { delete d.kind }, d => { d.sources[0].sha256 = '0'.repeat(64) }, d => { d.kind = 'unknown' }]) {
    const bad = structuredClone(doc); change(bad); writeFileSync(input, JSON.stringify(bad))
    assert.equal(run(root, 'build', input, '-o', output).status, 1)
    assert.equal(readFileSync(output, 'utf8'), html)
  }
  const oversized = structuredClone(doc)
  oversized.sections[1].markdown += `\n| Mesure | ${'Mesure stable. '.repeat(15)}\\| ${'Mesure stable. '.repeat(20)} |`
  const refused = portableValidator.validateFocusForPresentation(oversized)
  assert.equal(refused.ok, false)
  assert.ok(refused.issues.some(issue => issue.code === 'block_word_limit' && issue.message.includes('found 70 words')))
  writeFileSync(input, JSON.stringify(oversized))
  const rejected = run(root, 'build', input, '-o', output)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /block_word_limit/)
  assert.equal(readFileSync(output, 'utf8'), html)
}))

test('builds complete v2 evidence with distinct envelope and renderer fingerprints', () => isolated(root => {
  const doc = evidenceFixture(20_000, 31), input = join(root, 'evidence.json'), output = join(root, 'evidence.html')
  writeFileSync(input, JSON.stringify(doc))
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(readFileSync(output, 'utf8').match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.deepEqual(payload.document.sources, doc.sources)
  assert.equal(payload.document.hash, doc.hash)
  assert.equal(payload.build.increment, 'H1')
  assert.match(payload.build.envelopeSha256, /^[a-f0-9]{64}$/)
  assert.match(payload.build.rendererSha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(payload.build.formats, [1, 2])
}))

test('keeps previous output byte-identical on evidence integrity and version refusals', async t => {
  for (const [name, change, code] of [
    ['digest', d => { d.sources[0].sha256 = '0'.repeat(64) }, 'source_digest'],
    ['range', d => { d.citations[0].locator.end = 999 }, 'citation_range'],
    ['id', d => { d.sources.push(d.sources[0]) }, 'duplicate_id'],
    ['version', d => { d.schemaVersion = 3 }, 'unsupported_version'],
  ]) await t.test(name, () => isolated(root => {
    const doc = evidenceFixture(), input = join(root, 'bad.json'), output = join(root, 'old.html')
    change(doc); writeFileSync(input, JSON.stringify(doc)); writeFileSync(output, 'previous complete revision')
    const result = run(root, 'build', input, '-o', output)
    assert.equal(result.status, 1); assert.match(result.stderr, new RegExp(code))
    assert.equal(readFileSync(output, 'utf8'), 'previous complete revision')
  }))
})

test('preserves the complete previous revision when a write fails after partial bytes', () => isolated(root => {
  const input = join(root, 'dossier.json'), output = join(root, 'previous.html'), hook = join(root, 'fail-write.mjs')
  writeFileSync(input, JSON.stringify(fixture())); writeFileSync(output, 'previous complete revision')
  writeFileSync(hook, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const write=fs.writeFileSync; fs.writeFileSync=(path,data,...args)=>{write(path,String(data).slice(0,80),...args);throw new Error('Injected partial write');}; syncBuiltinESMExports();`)
  const result = spawnSync(process.execPath, ['--import', hook, bin, 'focus', 'build', input, '-o', output], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, 'h2a') },
  })
  assert.equal(result.status, 1); assert.match(result.stderr, /Injected partial write/)
  assert.equal(readFileSync(output, 'utf8'), 'previous complete revision')
}))

test('builds the shipped template into one portable validated HTML file', () => isolated((root) => {
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(fixture()))
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 0, result.stderr)
  const html = readFileSync(output, 'utf8')
  assert.match(result.stdout, /validated/)
  assert.match(html, /<title>Décision dossiers — format de présentation<\/title>/)
  assert.match(html, /data-focus-document/)
  const embedded = JSON.parse(html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.equal(validateDecisionDossierForPresentation(embedded.document).ok, true)
  assert.equal(embedded.document.sections.find(s => s.kind === 'diagram').scene.profileRefs[0], 'generic@1')
  writeFileSync(input, JSON.stringify(embedded.document))
  assert.equal(run(root, 'build', input, '-o', output).status, 0, 'the embedded canonical document can be rebuilt')
  const drawing = embedded.diagrams.ecosystem
  assert.match(drawing.wide.expandedSvg, /data-scene-occurrence/, 'the DS renderDossierDiagramSvg drawing is embedded')
  assert.match(drawing.narrow.expandedSvg, /^<svg\b/)
  assert.doesNotMatch(html, /st-dossier__diagramViewport|mountDossier/, 'the page bundles no diagram engine')
  assert.doesNotMatch(html, /<(?:script|link|img)[^>]+(?:src|href)=["'](?:https?:|\/|\.\/)/i)
  assert.doesNotMatch(html, /@import\s|url\(["']?https?:/i)
}))

test('refuses technocratic dossiers before creating or replacing output', () => isolated((root) => {
  const doc = fixture()
  delete doc.readability
  doc.title = 'Apply L06b under MH-L3'
  const input = join(root, 'bad.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  writeFileSync(output, 'previous dossier')
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /missing_owner_request/)
  assert.match(result.stderr, /undefined_code/)
  assert.equal(readFileSync(output, 'utf8'), 'previous dossier')
}))

test('refuses unknown document fields and invalid recommendations', () => isolated((root) => {
  for (const change of [d => { d.extra = true }, d => { d.sections.find(s => s.kind === 'question').recommendedOptionId = 'missing' }]) {
    const doc = fixture(); change(doc)
    const input = join(root, 'bad.json'), output = join(root, 'decision.html')
    writeFileSync(input, JSON.stringify(doc))
    const result = run(root, 'build', input, '-o', output)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(existsSync(output), false)
  }
}))

test('escapes hostile dossier text without executing markup', () => isolated((root) => {
  const doc = fixture()
  doc.sections.find(s => s.kind === 'prose').markdown = 'En bref : </script><img src=x onerror=alert()> & é.'
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 0, result.stderr)
  const html = readFileSync(output, 'utf8')
  assert.doesNotMatch(html, /<img src=x/)
  assert.match(html, /\\u003c\/script>/)
}))

test('exports a reusable template and refuses invalid CLI arguments', () => isolated((root) => {
  const output = join(root, 'template.json')
  assert.equal(run(root, 'template', '-o', output).status, 0)
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), fixture())
  for (const args of [['build'], ['build', output], ['build', output, '-o'], ['build', output, '-o', 'x', '--typo']]) {
    assert.equal(run(root, ...args).status, 2, args.join(' '))
  }
  assert.equal(run(root, 'build', output, '-o', output).status, 1)
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), fixture())
}))

test('resolves ecosystem references and refuses unknown scenes and unsupported diagrams', () => isolated((root) => {
  const catalog = JSON.parse(readFileSync(join(kit, 'ecosystem.json'), 'utf8'))
  const all = JSON.stringify(catalog)
  for (const name of ['h2a', 'cluster-mesh', 'llm-gateway', 'llm-mesh', 'track', 'engram', 'design-system', 'codex', 'claude', 'sentropic']) assert.ok(all.includes(name), name)
  for (const source of ['ecosystem:unknown', 'sequenceDiagram\nA->>B: hello']) {
    const doc = fixture(); doc.sections.find(s => s.kind === 'diagram').source = source
    const input = join(root, 'bad.json'), output = join(root, 'decision.html')
    writeFileSync(input, JSON.stringify(doc))
    const result = run(root, 'build', input, '-o', output)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(existsSync(output), false)
  }
}))

test('validates every catalog scene and a custom flowchart through the canonical gate', () => isolated((root) => {
  const catalog = JSON.parse(readFileSync(join(kit, 'ecosystem.json'), 'utf8'))
  const profile = 'flowchart LR\nhub["h2a"]\nwork["track"]\nhub -->|travail| work'
  for (const source of [...Object.keys(catalog.scenes).map(n => `ecosystem:${n}`), profile]) {
    const doc = fixture(); doc.sections.find(s => s.kind === 'diagram').source = source
    if (source === profile) doc.sections.push(r7Section())
    const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
    writeFileSync(input, JSON.stringify(doc))
    const result = run(root, 'build', input, '-o', output)
    assert.equal(result.status, 0, result.stderr)
    const html = readFileSync(output, 'utf8')
    const payload = JSON.parse(html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
    assert.equal(validateDecisionDossierForPresentation(payload.document).ok, true)
  }
}))

test('accepts schema-valid diagram IDs that match object prototype keys', () => isolated((root) => {
  const doc = fixture(); doc.sections.find(s => s.kind === 'diagram').id = '__proto__'
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(readFileSync(output, 'utf8').match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.equal(payload.document.sections.find(s => s.id === '__proto__').scene.profileRefs[0], 'generic@1')
}))

test('emits diagram-core generic@1 documents for every ecosystem diagram and preserves them on rebuild', () => isolated((root) => {
  const catalog = JSON.parse(readFileSync(join(kit, 'ecosystem.json'), 'utf8'))
  for (const name of Object.keys(catalog.scenes)) {
    const doc = fixture(); doc.sections.find(s => s.kind === 'diagram').source = `ecosystem:${name}`
    const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
    writeFileSync(input, JSON.stringify(doc))
    const result = run(root, 'build', input, '-o', output)
    assert.equal(result.status, 0, result.stderr)
    const payload = JSON.parse(readFileSync(output, 'utf8').match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
    const scene = payload.document.sections.find(s => s.kind === 'diagram').scene
    assert.ok(scene, name)
    assert.deepEqual(Object.keys(scene).sort(), ['documentId', 'schemaVersion', 'revision', 'profileRefs', 'typeDefinitions', 'entities', 'relations', 'ports', 'resources', 'extensions'].sort())
    assert.match(scene.documentId, /^document:/)
    assert.deepEqual(scene.schemaVersion, { major: 1, minor: 1 })
    assert.equal(scene.revision, 0)
    assert.deepEqual(scene.profileRefs, ['generic@1'])
    for (const key of ['typeDefinitions', 'ports', 'resources']) assert.deepEqual(scene[key], {})
    assert.deepEqual(scene.extensions, [])
    for (const [id, entity] of Object.entries(scene.entities)) {
      assert.match(id, /^entity:/)
      assert.deepEqual(entity, { id, profile: 'generic@1', type: 'node', attributes: { name: { kind: 'text', value: entity.attributes.name.value } } })
    }
    for (const [id, relation] of Object.entries(scene.relations)) {
      assert.match(id, /^relation:/)
      assert.deepEqual(Object.keys(relation).sort(), ['id', 'profile', 'type', 'endpoints', 'attributes'].sort())
      assert.equal(relation.id, id)
      assert.equal(relation.profile, 'generic@1')
      assert.equal(relation.type, 'link')
      assert.deepEqual(relation.endpoints.map(e => e.role), ['source', 'target'])
      for (const endpoint of relation.endpoints) assert.ok(Object.hasOwn(scene.entities, endpoint.target))
      assert.equal(relation.attributes.label.kind, 'text')
    }
    assert.equal(Object.hasOwn(payload, 'scenes'), false, 'no parallel Focus graph model')
    assert.doesNotMatch(JSON.stringify(scene), /"(?:view|views|geometry|position|layout|direction|width|height)"/)
    writeFileSync(input, JSON.stringify(payload.document))
    const rebuilt = run(root, 'build', input, '-o', output)
    assert.equal(rebuilt.status, 0, rebuilt.stderr)
    const again = JSON.parse(readFileSync(output, 'utf8').match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
    assert.deepEqual(again.document.sections.find(s => s.kind === 'diagram').scene, scene)
  }
}))

test('uses supplied diagram-core semantics instead of the Mermaid fallback or ecosystem macro', () => isolated((root) => {
  const scene = JSON.parse(readFileSync(join(kit, '../../focus/tests/diagram-core-generic.fixture.json'), 'utf8'))
  const doc = fixture(); doc.sections.find(s => s.kind === 'diagram').scene = scene
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(readFileSync(output, 'utf8').match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  const diagram = payload.document.sections.find(s => s.kind === 'diagram')
  assert.deepEqual(diagram.scene, scene)
  assert.equal(diagram.syntax, 'mermaid')
  assert.equal(diagram.source, 'ecosystem:overview')
  writeFileSync(input, JSON.stringify(payload.document))
  assert.equal(run(root, 'build', input, '-o', output).status, 0)
}))

test('refuses nested layout hints and malformed semantic records without replacing output', async t => {
  const changes = {
    'schema version hint': s => { s.schemaVersion.geometry = {} },
    'entity geometry': s => { s.entities['entity:coordinator'].attributes.geometry = {} },
    'name placement': s => { s.entities['entity:coordinator'].attributes.name.side = 'left' },
    'relation waypoints': s => { s.relations['relation:requests'].attributes.waypoints = [] },
    'relation attributes string': s => { s.relations['relation:requests'].attributes = 'invalid' },
    'relation attributes array': s => { s.relations['relation:requests'].attributes = [] },
    'relation attributes null': s => { s.relations['relation:requests'].attributes = null },
    'missing relation attributes': s => { delete s.relations['relation:requests'].attributes },
    'label placement': s => { s.relations['relation:requests'].attributes.label.side = 'left' },
    'endpoint side': s => { s.relations['relation:requests'].endpoints[0].side = 'left' },
    'null endpoint': s => { s.relations['relation:requests'].endpoints[0] = null },
    'containment attributes': s => { Object.values(s.relations).find(r => r.type === 'contains').attributes.label = { kind: 'text', value: 'Hidden' } },
  }
  for (const [name, change] of Object.entries(changes)) {
    await t.test(name, () => isolated(root => {
      const doc = fixture(), scene = JSON.parse(readFileSync(join(kit, '../../focus/tests/diagram-core-generic.fixture.json'), 'utf8'))
      change(scene); doc.sections.find(s => s.kind === 'diagram').scene = scene
      const input = join(root, 'bad.json'), output = join(root, 'decision.html')
      writeFileSync(input, JSON.stringify(doc)); writeFileSync(output, 'previous dossier')
      const result = run(root, 'build', input, '-o', output)
      assert.equal(result.status, 1, `${name}: ${result.stderr}`)
      assert.match(result.stderr, /Diagram "ecosystem":/, name)
      assert.equal(readFileSync(output, 'utf8'), 'previous dossier', name)
    }))
  }
})

test('budgets two ecosystem diagrams by their displayed labels instead of Mermaid syntax and comments', () => isolated((root) => {
  const doc = fixture()
  doc.readability.stakesLevel = 'low'; doc.readability.readingBudgetMinutes = 2
  doc.sections = doc.sections.filter(s => s.kind !== 'prose')
  doc.sections.find(s => s.kind === 'question').readingTimeMinutes = 0.8
  doc.sections.push({ ...doc.sections.find(s => s.kind === 'diagram'), id: 'second-diagram', targetRef: 'second-diagram' })
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 0, result.stderr)
}))

test('A21: dossier.template.json and dossier.evidence.template.json pass validateDecisionDossierForPresentation with 0 issues', () => {
  const v1Template = JSON.parse(readFileSync(join(kit, 'dossier.template.json'), 'utf8'))
  const v2Template = JSON.parse(readFileSync(join(kit, 'dossier.evidence.template.json'), 'utf8'))
  const res1 = validateDecisionDossierForPresentation(v1Template)
  const res2 = validateDecisionDossierForPresentation(v2Template)
  assert.equal(res1.ok, true, JSON.stringify(res1))
  assert.equal(res2.ok, true, JSON.stringify(res2))
})

test('A22: buildFocusDossier refuses a reference diagram (sourceRef) with a clear error naming diagramResolver and preserves previous output', () => isolated((root) => {
  const doc = fixture()
  const idx = doc.sections.findIndex(s => s.kind === 'diagram')
  doc.sections[idx] = {
    kind: 'diagram',
    id: 'architecture',
    targetRef: 'decision:focus-presentation',
    alt: 'Architecture par référence.',
    sourceRef: 'engram:diag-lot-map',
    renderComponent: 'GanttChart',
  }
  const input = join(root, 'ref-diagram.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  writeFileSync(output, 'previous portable bundle')
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Reference GanttChart -> engram:diag-lot-map requires a host diagram resolver/)
  assert.equal(readFileSync(output, 'utf8'), 'previous portable bundle')
}))

test('A24: focus-kit copies match the schemas and renderer manifest', () => {
  const v1Kit = readFileSync(join(kit, 'dossier.schema.json'))
  const v1Focus = readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v1.schema.json'))
  const v2Kit = readFileSync(join(kit, 'dossier.v2.schema.json'))
  const v2Focus = readFileSync(join(kit, '../../focus/schemas/decision-dossier-document.v2.schema.json'))
  assert.equal(Buffer.compare(v1Kit, v1Focus), 0)
  assert.equal(Buffer.compare(v2Kit, v2Focus), 0)
  const check = spawnSync(process.execPath, [fileURLToPath(new URL('../../../scripts/build-focus-dossier.mjs', import.meta.url)), '--check'], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
})

test('checks diagram-core visible text through the readability gate before replacing output', () => isolated((root) => {
  const scene = JSON.parse(readFileSync(join(kit, '../../focus/tests/diagram-core-generic.fixture.json'), 'utf8'))
  const doc = fixture(); doc.sections.find(s => s.kind === 'diagram').scene = scene
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  for (const text of [scene.entities['entity:coordinator'].attributes.name, scene.relations['relation:requests'].attributes.label]) {
    const previous = text.value; text.value = 'Apply L06b under MH-L3'
    writeFileSync(input, JSON.stringify(doc)); writeFileSync(output, 'previous dossier')
    const result = run(root, 'build', input, '-o', output)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /undefined_code/)
    assert.equal(readFileSync(output, 'utf8'), 'previous dossier')
    text.value = previous
  }
}))

test('ships only runtime assets and builds from an extracted npm tarball', () => isolated((root) => {
  const packageDir = fileURLToPath(new URL('../', import.meta.url))
  const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root, packageDir], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root },
  })
  assert.equal(packed.status, 0, packed.stderr)
  const [pkg] = JSON.parse(packed.stdout)
  const assets = pkg.files.filter(f => f.path.startsWith('focus-kit/')).map(f => f.path)
  assert.ok(assets.includes('focus-kit/renderer.html'))
  assert.ok(assets.includes('focus-kit/dossier.schema.json'))
  assert.equal(assets.some(p => p.includes('node_modules') || p.includes('/test/') || p.includes('/src/')), false, 'frontend toolchain must not ship')
  const installed = join(root, 'install/node_modules/@sentropic/h2a')
  mkdirSync(installed, { recursive: true })
  const extracted = spawnSync('tar', ['-xzf', join(root, pkg.filename), '-C', installed, '--strip-components=1'], { encoding: 'utf8' })
  assert.equal(extracted.status, 0, extracted.stderr)
  const metadata = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  const modules = join(root, 'install/node_modules')
  for (const dependency of Object.keys(metadata.dependencies)) {
    const dest = join(modules, dependency)
    mkdirSync(join(dest, '..'), { recursive: true })
    symlinkSync(fileURLToPath(new URL(`../../../node_modules/${dependency}`, import.meta.url)), dest, 'junction')
  }
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(fixture()))
  const result = spawnSync(process.execPath, [join(installed, 'dist/bin.js'), 'focus', 'build', input, '-o', output], {
    encoding: 'utf8', cwd: root, env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, 'store') },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(output, 'utf8'), /data-focus-document/)
}))

test('FA-H1: writeFocusArtifactFile replaces publishFocusArtifact and build embeds un-enriched canonical documentDigest', async () => {
  const mod = await import('../dist/focus-build.js')
  assert.equal(typeof mod.writeFocusArtifactFile, 'function', 'writeFocusArtifactFile must be exported')
  assert.equal(mod.publishFocusArtifact, undefined, 'publishFocusArtifact must be renamed and removed')

  const { baseDigest, canonicalJson } = await import('@sentropic/focus/editing')
  const { createHash } = await import('node:crypto')
  isolated(root => {
    const doc = fixture()
    const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
    const canonical = canonicalJson(doc)
    assert.equal(canonical.endsWith('\n'), false)
    writeFileSync(input, canonical, 'utf8')
    const expectedDigest = `sha256:${createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex')}`
    assert.equal(expectedDigest, baseDigest(doc))

    const result = run(root, 'build', input, '-o', output)
    assert.equal(result.status, 0, result.stderr)
    const payload = JSON.parse(readFileSync(output, 'utf8').match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
    assert.equal(payload.build.documentDigest, expectedDigest, 'build.documentDigest must hash un-enriched canonical source')
    assert.notEqual(payload.build.documentDigest, baseDigest(payload.document), 'enriched sections must not affect documentDigest')
    assert.match(payload.build.envelopeSha256, /^[a-f0-9]{64}$/)
    assert.match(payload.build.rendererSha256, /^[a-f0-9]{64}$/)
    assert.match(payload.build.validatorSha256, /^[a-f0-9]{64}$/)
  })
})

test('FA-H1: CLI focus check validates without mutation, enforces R2-R6/bounds, and matches build on local corpus', async () => {
  const { createHash } = await import('node:crypto')
  const { readdirSync } = await import('node:fs')
  const { buildFocusArtifactManifest } = await import('@sentropic/focus/artifact')

  isolated(root => {
    const doc = fixture()
    const input = join(root, 'dossier.json')
    const output = join(root, 'decision.html')
    const raw = JSON.stringify(doc, null, 2)
    writeFileSync(input, raw, 'utf8')
    const beforeFiles = readdirSync(root).sort()

    // Valid check without previous manifest: zero mutation.
    const okCheck = run(root, 'check', input)
    assert.equal(okCheck.status, 0, okCheck.stderr)
    const checked = JSON.parse(okCheck.stdout)
    assert.equal(checked.ok, true)
    assert.match(checked.documentDigest, /^sha256:[a-f0-9]{64}$/)
    assert.equal(checked.bindingName, `focus:${doc.ref}`)
    assert.equal(checked.revisionSeq, 1)
    assert.deepEqual(readdirSync(root).sort(), beforeFiles, 'check must not create files')
    assert.equal(readFileSync(input, 'utf8'), raw, 'check must not mutate input')

    // Local corpus parity between check and build (R5, R6, bindingName, shared targetRef).
    const sharedTarget = structuredClone(doc)
    sharedTarget.sections.filter(s => s.kind === 'prose').forEach(s => { s.targetRef = 'shared:ref' })
    writeFileSync(input, JSON.stringify(sharedTarget), 'utf8')
    assert.equal(run(root, 'check', input).status, 0)
    assert.equal(run(root, 'build', input, '-o', output).status, 0)
    const intactHtml = readFileSync(output, 'utf8')

    const localRefusals = [
      ['R5 space in id', d => { d.sections[0].id = 'bad id' }, 'focus-anchor-not-anchorable', '$.sections[0].id'],
      ['R5 space in ref', d => { d.ref = 'decision:bad ref' }, 'focus-anchor-not-anchorable', '$.ref'],
      ['R6 id equals ref', d => { d.sections[0].id = d.ref }, 'focus-anchor-equals-document-ref', '$.sections[0].id'],
      ['bindingName > 128', d => { d.ref = 'r'.repeat(123) }, 'focus-binding-name-too-long', '$.ref'],
      ['R2 duplicate_id', d => { d.sections.at(-1).id = d.sections[0].id }, 'duplicate_id', '$.sections'],
    ]
    for (const [label, mutate, code, pathPrefix] of localRefusals) {
      const bad = structuredClone(doc)
      mutate(bad)
      writeFileSync(input, JSON.stringify(bad), 'utf8')

      const cRes = run(root, 'check', input)
      assert.equal(cRes.status, 1, `check must refuse ${label}`)
      const cPayload = JSON.parse(cRes.stdout)
      assert.equal(cPayload.ok, false)
      assert.ok(cPayload.refusals.some(r => r.code === code && r.path?.startsWith(pathPrefix)), `${label}: ${JSON.stringify(cPayload.refusals)}`)

      const bRes = run(root, 'build', input, '-o', output)
      assert.equal(bRes.status, 1, `build must refuse ${label}`)
      assert.match(bRes.stderr, new RegExp(code), label)
      assert.equal(readFileSync(output, 'utf8'), intactHtml, `build must preserve prior output on ${label}`)
    }

    // Oversized canonical dossier (> 1 048 576 bytes) refused by check.
    const huge = evidenceFixture()
    const payload = Buffer.alloc(790_000, 0x61)
    huge.sources.push({
      id: 'huge-blob',
      title: 'Volume excessif',
      origin: { uri: 'urn:fixture:huge' },
      mediaType: 'text/plain',
      encoding: 'base64',
      data: payload.toString('base64'),
      sha256: createHash('sha256').update(payload).digest('hex'),
      size: payload.byteLength,
    })
    const hugeInput = join(root, 'huge.json')
    writeFileSync(hugeInput, JSON.stringify(huge), 'utf8')
    const hugeRes = run(root, 'check', hugeInput)
    assert.equal(hugeRes.status, 1)
    const hugePayload = JSON.parse(hugeRes.stdout)
    assert.ok(hugePayload.refusals.some(r => r.code === 'focus-document-too-large' && r.path === '$'))

    // R3 & R4 with --previous-manifest.
    const manifest1 = buildFocusArtifactManifest({
      document: doc,
      renderer: { name: '@sentropic/design-system-elements', version: '0.3.0', entry: 'renderer/dossier.js', digest: `sha256:${'a'.repeat(64)}`, files: [], capabilities: [] },
      validator: { name: '@sentropic/focus', version: '0.6.1', digest: `sha256:${'b'.repeat(64)}` },
      generator: { name: '@sentropic/h2a', version: '0.98.11' },
      createdAt: '2026-11-20T00:00:00Z',
    })
    const manifestPath = join(root, 'prev.manifest.json')
    writeFileSync(manifestPath, JSON.stringify(manifest1), 'utf8')

    const kindChanged = structuredClone(doc)
    const idx = kindChanged.sections.findIndex(s => s.id === 'rationale')
    kindChanged.sections[idx] = { kind: 'outcome', id: 'rationale', targetRef: 'rationale', modality: 'decision', statement: 'En bref : garder le portable.', questionId: 'format' }
    writeFileSync(input, JSON.stringify(kindChanged), 'utf8')
    const r3Res = run(root, 'check', input, '--previous-manifest', manifestPath)
    assert.equal(r3Res.status, 1)
    assert.ok(JSON.parse(r3Res.stdout).refusals.some(r => r.code === 'focus-anchor-kind-changed' && r.path === `$.sections[${idx}].id`))

    // Retire rationale in rev 2, then reuse rationale against manifest2 -> R4.
    const rev2 = structuredClone(doc)
    rev2.sections = rev2.sections.filter(s => s.id !== 'rationale')
    const manifest2 = buildFocusArtifactManifest({
      document: rev2,
      renderer: manifest1.renderer,
      validator: manifest1.validator,
      generator: manifest1.generator,
      previousManifest: manifest1,
      createdAt: '2026-11-20T01:00:00Z',
    })
    writeFileSync(manifestPath, JSON.stringify(manifest2), 'utf8')
    writeFileSync(input, JSON.stringify(doc), 'utf8')
    const r4Res = run(root, 'check', input, '--previous-manifest', manifestPath)
    assert.equal(r4Res.status, 1)
    assert.ok(JSON.parse(r4Res.stdout).refusals.some(r => r.code === 'focus-anchor-reused' && r.path === `$.sections[${idx}].id`))
  })
})

test('the build payload sits at the head of the body the bundle reads', () => isolated((root) => {
  const input = join(root, 'dossier.json'), frag = join(root, 'fragment.html')
  writeFileSync(input, JSON.stringify(fixture()))
  assert.equal(run(root, 'build', input, '-o', frag, '--target', 'artifact').status, 0)
  const fragment = readFileSync(frag, 'utf8')
  // The renderer's bundle reads `[data-focus-document]` synchronously, so the payload must come
  // right after the stylesheet's newline — never appended after the mount it has to feed.
  const payload = fragment.match(/<script type="application\/json" data-focus-document>[\s\S]*?<\/script>/)[0]
  const bodyStart = fragment.indexOf('</style>') + '</style>'.length + '\n'.length
  assert.equal(fragment.slice(bodyStart, bodyStart + payload.length), payload)
  assert.ok(fragment.indexOf(payload) < fragment.indexOf('id="app"'))
}))

test('artifact target emits a shell-safe fragment without document shell or CSP meta', () => isolated((root) => {
  const doc = fixture()
  const input = join(root, 'dossier.json'), full = join(root, 'full.html'), frag = join(root, 'fragment.html')
  writeFileSync(input, JSON.stringify(doc))
  // Default output stays a full standalone document for file:// use.
  assert.equal(run(root, 'build', input, '-o', full).status, 0)
  const html = readFileSync(full, 'utf8')
  assert.match(html, /^<!doctype html>/i)
  assert.match(html, /<html[\s>]/i)
  assert.match(html, /<body[\s>]/i)
  assert.match(html, /Content-Security-Policy/)
  const documentPayload = JSON.parse(html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.equal(documentPayload.target, 'document')
  // Artifact publishing gets a fragment: title + style + body content only.
  const built = run(root, 'build', input, '-o', frag, '--target', 'artifact')
  assert.equal(built.status, 0, built.stderr)
  const fragment = readFileSync(frag, 'utf8')
  assert.doesNotMatch(withoutScripts(fragment), /<!doctype/i)
  assert.doesNotMatch(withoutScripts(fragment), /<html[\s>]/i)
  assert.doesNotMatch(withoutScripts(fragment), /<head[\s>]/i)
  assert.doesNotMatch(withoutScripts(fragment), /<\/head>/i)
  assert.doesNotMatch(withoutScripts(fragment), /<body[\s>]/i)
  assert.doesNotMatch(withoutScripts(fragment), /<\/body>/i)
  assert.doesNotMatch(withoutScripts(fragment), /<\/html>/i)
  assert.doesNotMatch(withoutScripts(fragment), /Content-Security-Policy/)
  assert.match(fragment, /<title>[^<]+<\/title>/)
  assert.match(fragment, /<style>[\s\S]+<\/style>/)
  assert.match(fragment, /data-focus-document/)
  assert.match(fragment, /id="app"/)
  const payload = JSON.parse(fragment.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.equal(payload.target, 'artifact')
  assert.deepEqual(payload.document.title, doc.title)
  assert.equal(run(root, 'build', input, '-o', frag, '--target', 'popup').status, 2)
}))

test('artifact fragment offers an open-in-new-tab alternative where download is blocked', () => isolated((root) => {
  const doc = evidenceFixture(2_000, 7)
  const input = join(root, 'evidence.json'), frag = join(root, 'fragment.html')
  writeFileSync(input, JSON.stringify(doc))
  const built = run(root, 'build', input, '-o', frag, '--target', 'artifact')
  assert.equal(built.status, 0, built.stderr)
  const fragment = readFileSync(frag, 'utf8')
  assert.doesNotMatch(withoutScripts(fragment), /<!doctype/i)
  assert.doesNotMatch(withoutScripts(fragment), /Content-Security-Policy/)
  assert.match(fragment, /nouvel onglet/)
  assert.match(fragment, /target="_blank"/)
  const payload = JSON.parse(fragment.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.equal(payload.target, 'artifact')
  assert.ok(payload.document.sources.length > 0)
}))

test('kit shell keeps a single DS container gutter', () => {
  const css = readFileSync(join(kit, 'src/style.css'), 'utf8')
  const mainRule = css.match(/(^|\n)main\s*\{([^}]+)\}/)
  assert.ok(mainRule)
  assert.doesNotMatch(mainRule[2], /max-width|padding-inline|--st-container-lg/)
  assert.match(mainRule[2], /padding-block/)
})
test('theme CSS: omitted option preserves byte-identical portable HTML and CSP against main 581c63eede (document & artifact)', async () => {
  const { createHash } = await import('node:crypto')
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
  const escapeHtml = (value) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  const originalArtifactSlice = (html) => {
    const titleStart = html.indexOf('<title>'), titleEnd = html.indexOf('</title>')
    const styleStart = html.indexOf('<style>'), styleEnd = html.indexOf('</style>')
    const bodyStart = html.indexOf('<body>'), bodyEnd = html.lastIndexOf('</body>')
    assert.ok(titleStart >= 0 && titleStart < titleEnd && titleEnd < styleStart && styleStart < styleEnd && styleEnd < bodyStart && bodyStart < bodyEnd)
    return `${html.slice(titleStart, titleEnd + '</title>'.length)}\n${html.slice(styleStart, styleEnd + '</style>'.length)}\n${html.slice(bodyStart + '<body>'.length, bodyEnd)}`
  }

  await isolated(async (root) => {
    const doc = fixture()
    const input = join(root, 'dossier.json')
    const outDoc = join(root, 'default-doc.html')
    const outArt = join(root, 'default-art.html')
    writeFileSync(input, JSON.stringify(doc), 'utf8')
    assert.equal(run(root, 'build', input, '-o', outDoc).status, 0)
    assert.equal(run(root, 'build', input, '-o', outArt, '--target', 'artifact').status, 0)
    const htmlDoc = readFileSync(outDoc, 'utf8')
    const htmlArt = readFileSync(outArt, 'utf8')
    assert.equal(htmlDoc, buildFocusDossier(doc))
    assert.equal(htmlDoc, buildFocusDossier(doc, {}))
    assert.equal(htmlArt, buildFocusDossier(doc, { target: 'artifact' }))
    assert.equal(htmlArt, buildFocusDossier(doc, { target: 'artifact', renderer: 'svelte' }))
    assert.doesNotMatch(htmlDoc, /data-focus-theme/)
    assert.doesNotMatch(htmlDoc, /data-theme=/)
    assert.doesNotMatch(htmlArt, /data-focus-theme/)
    assert.doesNotMatch(htmlArt, /data-theme=/)

    const rendererHtml = readFileSync(join(kit, 'renderer.html'), 'utf8')
    const manifest = JSON.parse(readFileSync(join(kit, 'renderer-manifest.json'), 'utf8'))
    const docPayload = htmlDoc.match(/<script type="application\/json" data-focus-document>[\s\S]*?<\/script>/)?.[0]
    const artPayload = htmlArt.match(/<script type="application\/json" data-focus-document>[\s\S]*?<\/script>/)?.[0]
    assert.ok(docPayload && artPayload)
    const expectedDoc = rendererHtml
      .replace('<!--FOCUS_TITLE-->', () => escapeHtml(doc.title))
      .replace('<!--FOCUS_PAYLOAD-->', () => docPayload)
    const expectedArt = originalArtifactSlice(
      rendererHtml
        .replace('<!--FOCUS_TITLE-->', () => escapeHtml(doc.title))
        .replace('<!--FOCUS_PAYLOAD-->', () => artPayload),
    )
    assert.equal(htmlDoc, expectedDoc)
    assert.equal(htmlArt, expectedArt)

    // Pinned SHA-256 captured on main 581c63eede for the untouched focus-kit assets.
    if (
      manifest.html === '210b94d79aba31b01c5af031df1a85ca53269accd30538b4397e88d8ee0f957a' &&
      manifest.diagramViews === '145d491aa868e16317811199883aa071b723d83b0005dcc29a3ac18284a86f23' &&
      manifest.rendererVersion === '0.98.11' &&
      manifest.sources?.['dossier.template.json'] === '04cdc8953a58210243b2b64f186f572fe77f783f02b15ac9cffd2f0bf20df72f' &&
      manifest.sources?.['ecosystem.json'] === 'f28ebf603131cbb0388dfb04f09db4991110af5e40c18873056aad9bd974f2df'
    ) {
      assert.equal(sha256(htmlDoc), '988a427882ecc277d2f0cf347cfd8d3ab3ef2b57d07e8f9eae947f044448fdd3')
      assert.equal(sha256(htmlArt), '8b9efd25f787eb354cff1a9fbbb564e1f3c870f10f7f70d155491212f3abfb0b')
    }

    const rendererCsp = rendererHtml.match(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/)?.[0]
    assert.ok(rendererCsp)
    assert.ok(htmlDoc.includes(rendererCsp))
  })
})

test('theme CSS: artifact target keeps <body> and <script> comments in CSS strictly inside a single <style data-focus-theme>', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  isolated((root) => {
    const doc = fixture()
    const input = join(root, 'dossier.json')
    const cssPath = join(root, 'hostile-comments.css')
    const outNoId = join(root, 'artifact-no-id.html')
    const outWithId = join(root, 'artifact-with-id.html')
    const css = [
      '/* <body> */',
      '/* <script>window.__injected = "theme-css-script-ran"</script> */',
      ':root{--st-semantic-feedback-info:#4a4f8f}',
    ].join('\n')
    writeFileSync(input, JSON.stringify(doc), 'utf8')
    writeFileSync(cssPath, css, 'utf8')

    for (const [args, expectedId, outPath] of [
      [['build', input, '-o', outNoId, '--target', 'artifact', '--theme-css', cssPath], undefined, outNoId],
      [['build', input, '-o', outWithId, '--target', 'artifact', '--theme-css', cssPath, '--theme-id', 'devmtl'], 'devmtl', outWithId],
    ]) {
      const res = run(root, ...args)
      assert.equal(res.status, 0, res.stderr)
      const fragment = readFileSync(outPath, 'utf8')
      assert.equal(fragment, buildFocusDossier(doc, { target: 'artifact', themeCss: css, ...(expectedId ? { themeId: expectedId } : {}) }))
      const themeMatches = [...fragment.matchAll(/<style data-focus-theme>/g)]
      assert.equal(themeMatches.length, 1, 'fragment must contain exactly one <style data-focus-theme>')
      const themeStart = themeMatches[0].index
      const themeClose = fragment.indexOf('</style>', themeStart)
      assert.ok(themeClose > themeStart)
      assert.equal(fragment.slice(themeStart, themeClose + '</style>'.length), `<style data-focus-theme>${css}</style>`)
      const outsideThemeStyle = `${fragment.slice(0, themeStart)}${fragment.slice(themeClose + '</style>'.length)}`
      const baselineFragment = buildFocusDossier(doc, { target: 'artifact' })
      assert.equal(
        (outsideThemeStyle.match(/<script\b/gi) ?? []).length,
        (baselineFragment.match(/<script\b/gi) ?? []).length,
        'theme CSS must not introduce any <script> outside <style data-focus-theme>',
      )
      assert.doesNotMatch(outsideThemeStyle, /window\.__injected|theme-css-script-ran/i)
      assert.doesNotMatch(withoutScripts(outsideThemeStyle), /<!doctype|<html[\s>]|<head[\s>]|<\/head>|<body[\s>]|<\/body>|<\/html>|Content-Security-Policy/i)
      if (expectedId) {
        assert.ok(outsideThemeStyle.includes(`<div data-theme="${expectedId}">`))
      }
    }
  })
})

test('theme CSS: inlines valid CSS after base styles, sets data-theme only with --theme-id, allows data: URLs, and leaves CSP unchanged', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  isolated((root) => {
    const doc = fixture()
    const input = join(root, 'dossier.json')
    const cssPath = join(root, 'devmtl.css')
    const outNoId = join(root, 'themed-no-id.html')
    const outWithId = join(root, 'themed-with-id.html')
    const css = `:root, [data-theme="devmtl"] {\n  --st-semantic-surface-default: #0b0e14;\n  --st-semantic-text-primary: #f8fafc;\n}\n.title-band { background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%3E%3C/svg%3E"); }\n`
    writeFileSync(input, JSON.stringify(doc), 'utf8')
    writeFileSync(cssPath, css, 'utf8')

    const rendererCsp = readFileSync(join(kit, 'renderer.html'), 'utf8').match(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/)?.[0]
    assert.ok(rendererCsp)
    assert.match(rendererCsp, /style-src 'unsafe-inline'/)

    const resNoId = run(root, 'build', input, '-o', outNoId, '--theme-css', cssPath)
    assert.equal(resNoId.status, 0, resNoId.stderr)
    const htmlNoId = readFileSync(outNoId, 'utf8')
    assert.ok(htmlNoId.includes(rendererCsp), 'CSP meta must stay unchanged')
    const rootTagNoId = htmlNoId.match(/<html\b[^>]*>/i)?.[0] ?? ''
    assert.equal(rootTagNoId, '<html lang="fr">')
    assert.doesNotMatch(rootTagNoId, /data-theme=/)
    const baseStyleEndNoId = htmlNoId.indexOf('</style>')
    const themeStyleIdxNoId = htmlNoId.indexOf('<style data-focus-theme>')
    assert.ok(baseStyleEndNoId > 0 && themeStyleIdxNoId > baseStyleEndNoId, '<style data-focus-theme> must appear after base styles')
    assert.ok(themeStyleIdxNoId < htmlNoId.indexOf('</head>'))
    assert.ok(htmlNoId.includes(`<style data-focus-theme>${css}</style>`))

    const resWithId = run(root, 'build', input, '-o', outWithId, '--theme-css', cssPath, '--theme-id', 'devmtl')
    assert.equal(resWithId.status, 0, resWithId.stderr)
    const htmlWithId = readFileSync(outWithId, 'utf8')
    assert.ok(htmlWithId.includes(rendererCsp), 'CSP meta must stay unchanged')
    assert.match(htmlWithId, /<html lang="fr" data-theme="devmtl">/)
    assert.ok(htmlWithId.includes(`<style data-focus-theme>${css}</style>`))
    assert.ok(htmlWithId.includes('<style data-focus-theme-bridge>[data-theme="devmtl"] [data-st-theme]{--st-semantic-surface-default:inherit;--st-semantic-text-primary:inherit}</style>'))

    // Artifact target retains theme CSS after base styles and applies data-theme on root container.
    const frag = buildFocusDossier(doc, { target: 'artifact', themeCss: css, themeId: 'devmtl' })
    assert.doesNotMatch(withoutScripts(frag), /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]|Content-Security-Policy/i)
    assert.ok(frag.indexOf('<style data-focus-theme>') > frag.indexOf('</style>'))
    assert.ok(frag.includes(`<style data-focus-theme>${css}</style>`))
    assert.ok(frag.includes('<div data-theme="devmtl">'))
  })
})

test('theme CSS: refuses @import, external/non-data url(), </style, oversized files, invalid themeId, and preserves prior output', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { FOCUS_THEME_MAX_CSS_BYTES, renderHtml } = await import('@sentropic/focus')
  const { run: runFocusCli } = await import('@sentropic/focus/cli')
  assert.equal(typeof runFocusCli, 'function')
  assert.equal(typeof renderHtml, 'function')

  isolated((root) => {
    const doc = fixture()
    const input = join(root, 'dossier.json')
    const output = join(root, 'decision.html')
    writeFileSync(input, JSON.stringify(doc), 'utf8')
    writeFileSync(output, 'previous intact portable dossier', 'utf8')

    const badCases = [
      ['@import', `@import "https://cdn.example/theme.css";`, /@import/i],
      ['@IMPORT uppercase', `@IMPORT url("a.css");`, /@import/i],
      ['@import escaped', `@\\69 mport "a.css";`, /@import/i],
      ['external https url()', `body { background: url("https://evil.example/bg.png"); }`, /url\(/i],
      ['root-relative url()', `body { background: url(/assets/bg.png); }`, /url\(/i],
      ['relative url()', `body { background: url(./bg.png); }`, /url\(/i],
      ['empty url()', `body { background: url(); }`, /url\(/i],
      ['escaped url()', `body { background: u\\72 l("https://evil.example/bg.png"); }`, /url\(/i],
      ['image-set external string', `body{background-image:image-set("https://example.invalid/a.png" 1x)}`, /image-set\(/i],
      ['-webkit-image-set external string', `main{background-image:-webkit-image-set("https://example.invalid/b.png" 1x)}`, /-webkit-image-set\(/i],
      ['image-set var()', `:root{--leak:"https://example.invalid/c.png"} body{background-image:image-set(var(--leak) 1x)}`, /image-set\(.*var\(/i],
      ['image-set escaped', `body{background-image:\\69 mage-set("https://example.invalid/a.png" 1x)}`, /image-set\(/i],
      ['image() external', `body{background-image:image("https://example.invalid/d.png")}`, /image\(/i],
      ['cross-fade() external', `body{background-image:cross-fade("https://example.invalid/e.png", "data:image/png;base64,AA")}`, /cross-fade\(/i],
      ['src() external', `body{background-image:src("https://example.invalid/f.png")}`, /src\(/i],
      ['image-set env()', `body{background-image:image-set(env(FOO) 1x)}`, /image-set\(.*env\(/i],
      ['image-set attr()', `body{background-image:image-set(attr(data-bg) 1x)}`, /image-set\(.*attr\(/i],
      ['</style breakout', `body { color: red; }</style><script>alert(1)</script>`, /<\/style/i],
      ['</STYLE in comment', `/* </STYLE> */`, /<\/style/i],
      ['oversized > 256 KiB', `/* ${'a'.repeat(FOCUS_THEME_MAX_CSS_BYTES)} */`, /256 KiB|maximum size/i],
    ]

    for (const [label, css, pattern] of badCases) {
      const cssPath = join(root, `${label.replace(/[^a-z0-9]+/gi, '_')}.css`)
      writeFileSync(cssPath, css, 'utf8')
      const res = run(root, 'build', input, '-o', output, '--theme-css', cssPath)
      assert.equal(res.status, 1, `${label}: expected exit 1, got ${res.status}`)
      assert.match(res.stderr, pattern, `${label}: ${res.stderr}`)
      assert.equal(readFileSync(output, 'utf8'), 'previous intact portable dossier', `${label}: prior output preserved`)
      assert.throws(() => buildFocusDossier(doc, { themeCss: css }), pattern, `${label}: API refuses`)
      assert.throws(() => renderHtml(doc, { renderMarkdown: (m) => `<p>${m}</p>`, sanitizeHtml: (h) => h }, { themeCss: css }), pattern, `${label}: renderHtml refuses`)
    }

    // Missing file, invalid theme-id, missing flag values, and CSS == output path.
    const missingRes = run(root, 'build', input, '-o', output, '--theme-css', join(root, 'does-not-exist.css'))
    assert.equal(missingRes.status, 1)
    assert.equal(readFileSync(output, 'utf8'), 'previous intact portable dossier')

    const validCss = join(root, 'ok.css')
    writeFileSync(validCss, ':root { --st-semantic-surface-default: #123456; }', 'utf8')
    assert.equal(run(root, 'build', input, '-o', output, '--theme-css', validCss, '--theme-id', 'bad id').status, 1)
    assert.equal(run(root, 'build', input, '-o', output, '--theme-css').status, 2)
    assert.equal(run(root, 'build', input, '-o', output, '--theme-id').status, 2)
    assert.equal(run(root, 'build', input, '-o', validCss, '--theme-css', validCss).status, 1)
    assert.equal(readFileSync(validCss, 'utf8'), ':root { --st-semantic-surface-default: #123456; }')

    // Also verify @sentropic/focus renderHtml byte-identical baseline & theme behavior directly in Node.
    const focusHooks = { renderMarkdown: (m) => `<p>${m}</p>`, sanitizeHtml: (h) => h }
    assert.equal(renderHtml(doc, focusHooks), renderHtml(doc, focusHooks, {}))
    const dataImageFnCss = [
      ':root { --st-a: 1; }',
      '.a { background-image: image-set("data:image/png;base64,AA" 1x, url("data:image/png;base64,BB") 2x); }',
      '.b { background-image: -webkit-image-set(url(data:image/png;base64,AA) 1x); }',
      '.c { background-image: image("data:image/png;base64,AA"); }',
      '.d { background-image: cross-fade(50% "data:image/png;base64,AA", url("data:image/png;base64,BB")); }',
      '.e { background-image: src("data:image/png;base64,AA"); }',
    ].join('\n')
    assert.ok(buildFocusDossier(doc, { themeCss: dataImageFnCss }).includes(`<style data-focus-theme>${dataImageFnCss}</style>`))
    const themedFocusHtml = renderHtml(doc, focusHooks, { themeCss: ':root { --st-a: 1; }', themeId: 'devmtl' })
    assert.ok(themedFocusHtml.includes('data-theme="devmtl"'))
    assert.ok(themedFocusHtml.includes('<style data-focus-theme>:root { --st-a: 1; }</style>'))
  })
})

test('F6: the portable builder refuses the removed field before writing output', () => isolated(root => {
  const doc = fixture()
  doc.sections.find(section => section.kind === 'diagram').diagramType = 'architecture'
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  writeFileSync(output, 'previous output')
  const checked = run(root, 'check', input)
  assert.equal(checked.status, 1)
  assert.match(checked.stderr, /diagramType was removed.*scene\.profileRefs/)
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /diagramType was removed.*scene\.profileRefs/)
  assert.equal(readFileSync(output, 'utf8'), 'previous output')
}))

test('canvas-storage builds 24 and 36 entity scenes within the layout CPU budget', () => {
  const adapter = new URL('../dist/focus-build.js', import.meta.url).href
  const input = new URL('../focus-kit/test/fixtures/canvas-storage.dossier.json', import.meta.url)
  // Keep the 10 s regression budget in child CPU time so descheduling on a
  // shared runner does not count as layout work. The separate wall watchdog
  // only interrupts a stuck child, including one blocked outside JavaScript.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const started = process.cpuUsage();
    const { buildFocusDossierWithDiagnostics, buildFocusReleaseBundle } = await import(${JSON.stringify(adapter)});
    const doc = JSON.parse(readFileSync(new URL(${JSON.stringify(input.href)})));
    const diagrams = doc.sections.filter(section => section.kind === 'diagram');
    const packages = diagrams.find(section => section.id === 'd-paquets');
    const processDiagram = diagrams.find(section => section.id === 'd-processus');
    assert.equal(Object.keys(packages.scene.entities).length, 24);
    assert.equal(Object.values(packages.scene.relations).filter(relation => relation.type === 'link').length, 26);
    assert.equal(Object.keys(processDiagram.scene.entities).length, 36);
    const before = JSON.stringify(doc);
    // Keep the captured dossier verbatim under the configurable prose limits.
    const proseLimits = {
      body: { maxSentenceWords: 22, maxBlockWords: 60, maxParagraphSentences: 6 },
      annex: { maxSentenceWords: 22, maxBlockWords: 60, maxParagraphSentences: 6 },
    };
    // Label overflow is blocking: no preview with a refused diagram.
    assert.throws(() => buildFocusDossierWithDiagnostics(doc, { proseLimits }),
      /Diagram "d-processus": the DS refuses labels that overflow their card or zone: card-overflow .*Shorten these labels and rebuild/);
    assert.equal(JSON.stringify(doc), before);

    // Keep the dense topology and give the 36-entity scene short display labels
    // so that the released views also exercise the successful DS layout path.
    const dense = structuredClone(processDiagram);
    for (const node of Object.values(dense.scene.entities)) {
      node.attributes.name.value = node.attributes.name.value.split(' · ')[0].slice(0, 24);
    }
    const releaseDoc = structuredClone(doc);
    releaseDoc.sections = releaseDoc.sections.flatMap(section => {
      if (section.id === dense.id) return [dense];
      return section.kind !== 'diagram' || section.id === packages.id ? [section] : [];
    });
    const sectionIds = new Set(releaseDoc.sections.map(section => section.id));
    releaseDoc.annexes.forEach(annex => { annex.backRefs = annex.backRefs.filter(id => sectionIds.has(id)); });
    const { artifact } = buildFocusReleaseBundle(releaseDoc, { includeHtml: false, includeArtifact: true, proseLimits });
    const views = JSON.parse(artifact.viewsJson).diagrams;
    for (const [id, count] of [['d-paquets', 24], ['d-processus', 36]]) {
      assert.equal(Object.keys(views[id].views.expanded.entityOccurrences).length, count);
      assert.notDeepEqual(views[id].views.folded, views[id].views.expanded);
    }
    const { user, system } = process.cpuUsage(started);
    assert.ok(user + system < 10_000_000, 'canvas-storage used ' + (user + system) / 1000 + ' ms CPU');
  `], { timeout: 60_000, killSignal: 'SIGKILL', encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test('the DS views closure remains portable and the older focus-views/1 companion stays readable', async () => {
  const { canonicalJsonString, validateFocusViewsDocument } = await import('@sentropic/focus/artifact')
  const { createHash } = await import('node:crypto')
  const { gzipSync } = await import('node:zlib')
  const frozen = JSON.parse(readFileSync(new URL('./fixtures/focus-views-0.5.0.frozen.json', import.meta.url)))
  assert.equal(createHash('sha256').update(canonicalJsonString(frozen)).digest('hex'),
    '662dcb830e735b1171e8d0982a4b9e02b78a28eb5e48dda6913bee036c5424fb')
  assert.equal(validateFocusViewsDocument(frozen).ok, true)
  const svelte = JSON.parse(readFileSync(join(kit, 'package.json'))).dependencies
  const vue = JSON.parse(readFileSync(join(kit, 'vue/package.json'))).dependencies
  // The DS renderer and its companions are pinned exactly; the Vue page draws no diagram.
  assert.equal(svelte['@sentropic/design-system-elements'], '0.22.0')
  assert.equal(svelte['@sentropic/diagram-canvas'], '0.30.0')
  assert.equal(svelte['@sentropic/diagram-core'], '0.19.0')
  for (const dep of ['design-system-themes', 'design-system-tokens']) {
    assert.equal(svelte['@sentropic/' + dep], vue['@sentropic/' + dep])
  }
  // The DS drawing engine moved from the page (renderer.html) to the build-time Node closure (diagram-views.mjs).
  // elements 0.22.0 draws narrow two-up cards inside zones and nested subgraphs on diagram-canvas 0.31.0.
  for (const [asset, limit] of [['diagram-views.mjs', 256 * 1024], ['renderer.html', 120 * 1024]]) {
    const bytes = gzipSync(readFileSync(join(kit, asset)), { level: 9 }).byteLength
    assert.ok(bytes <= limit, `${asset} gzip size ${bytes} exceeds ${limit} bytes`)
  }
})

// Owner rejection (02/12): an archimate@2 component scene rendered as one generic card, without the
// two r7 card types, the r7 connectors or a phone layout. Every diagram is now drawn by the DS
// renderDossierDiagramSvg at build time and the build refuses any degraded drawing.
const r7Section = () => JSON.parse(readFileSync(join(kit, 'test/fixtures/r7-components.section.json'), 'utf8'))
const withR7 = (change = () => {}) => {
  const doc = fixture(), section = r7Section()
  change(section)
  doc.sections = doc.sections.map(s => s.kind === 'diagram' ? section : s)
  return doc
}
const embeddedPayload = html => JSON.parse(html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
const refusedBuild = (root, doc) => {
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc)); writeFileSync(output, 'previous dossier')
  const result = run(root, 'build', input, '-o', output)
  assert.equal(result.status, 1, result.stderr)
  assert.equal(readFileSync(output, 'utf8'), 'previous dossier', 'no dossier is produced')
  return result.stderr
}

test('an archimate@2 component scene renders both r7 card types with DS markup and r7 connectors', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { diagramCards } = await import('../focus-kit/diagram-views.mjs')
  const payload = embeddedPayload(buildFocusDossier(withR7()))
  const wide = payload.diagrams['r7-components'].wide.expandedSvg
  const cards = diagramCards(wide)
  assert.equal(cards.get('entity:api').size, '460x200', 'v1 card')
  for (const id of ['entity:nav', 'entity:auth', 'entity:store']) assert.equal(cards.get(id).size, '352x154', `${id} v2 card`)
  assert.match(wide, /class="st-diagramCard" data-entity="entity:api" width="460" height="200"/)
  assert.match(wide, /class="st-diagramCard" data-entity="entity:nav" width="352" height="154"/)
  assert.deepEqual(new Set([...cards.values()].map(card => card.icon)), new Set(['api', 'web', 'identity', 'db']))
  assert.ok([...cards.values()].every(card => card.kicker && card.body), 'kicker and body are drawn')
  assert.match(wide, /data-connector-mode="r7"/)
  assert.match(wide, /var\(--st-component-diagramCard-border, var\(--st-semantic-border-strong\)\)/, 'DS theme tokens')
  assert.ok(payload.diagrams['r7-components'].wide.foldedSvg, 'folded variant')
})

test('a component scene has a real narrow phone view (<= 430 px) distinct from the wide view', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { svgViewBox, PHONE_MAX_WIDTH } = await import('../focus-kit/diagram-views.mjs')
  const drawing = embeddedPayload(buildFocusDossier(withR7())).diagrams['r7-components']
  const narrow = svgViewBox(drawing.narrow.expandedSvg), wide = svgViewBox(drawing.wide.expandedSvg)
  assert.ok(narrow.width <= PHONE_MAX_WIDTH && PHONE_MAX_WIDTH === 430, `narrow width ${narrow.width}`)
  assert.notEqual(narrow.raw, wide.raw)
  assert.equal(drawing.narrow.width, narrow.width)
})

test('the generic-card fallback blocks the build and names the section', () => isolated(root => {
  // Without its presentation extension every component falls back to the same generic card.
  const stderr = refusedBuild(root, withR7(section => {
    section.scene.extensions = section.scene.extensions.filter(e => e.namespace !== 'sentropic:diagram-presentation')
  }))
  assert.match(stderr, /Diagram "r7-components": generic-card fallback, the r7 card types are not rendered: all 4 components are the same generic card \(icon "base", empty body\)/)
}))

test('the gate refuses a drawing whose authored card type fell back to another card', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { checkDiagramDrawing } = await import('../focus-kit/diagram-views.mjs')
  const section = r7Section()
  const drawing = embeddedPayload(buildFocusDossier(withR7())).diagrams[section.id]
  const result = variant => ({ expandedSvg: variant.expandedSvg, foldedSvg: variant.foldedSvg ?? variant.expandedSvg })
  const good = { narrow: result(drawing.narrow), wide: result(drawing.wide) }
  assert.equal(checkDiagramDrawing(section.id, section.scene, good).r7Cards, true)
  const degraded = structuredClone(good)
  degraded.wide.expandedSvg = degraded.wide.expandedSvg
    .replace('data-entity="entity:nav" width="352" height="154"', 'data-entity="entity:nav" width="460" height="200"')
    .replace(/(data-entity="entity:auth"[\s\S]*?)class="st-diagramCard-body"/, '$1class="st-diagramCard-other"')
  assert.throws(() => checkDiagramDrawing(section.id, section.scene, degraded), error =>
    error.code === 'diagram-generic-card' && /entity:nav « Navigateur » is drawn 460x200 instead of the v2 card/.test(error.message) &&
    /entity:auth « Session » lost its body text/.test(error.message))
})

test('the narrow-view gate refuses a component scene whose narrow view exceeds the phone budget', () => isolated(root => {
  const stderr = refusedBuild(root, withR7(section => {
    section.scene.extensions = section.scene.extensions.filter(e => e.namespace !== 'sentropic:ds-layout-hints')
  }))
  assert.match(stderr, /Diagram "r7-components": the narrow \(phone\) view is \d+ px wide.*unreadable on a phone/)
}))

test('a label overflow refusal from the DS stays blocking and tells the author what to shorten', () => isolated(root => {
  const stderr = refusedBuild(root, withR7(section => {
    section.scene.entities['entity:store'].attributes.name.value = 'Dossiers partagés du poste'
  }))
  assert.match(stderr, /Diagram "r7-components": the DS refuses labels that overflow their card or zone: card-overflow entity:store « Dossiers partagés du poste » \(title\)\. Shorten these labels and rebuild\./)
}))

test('the DS workflow family guard refuses a workflow drawn over components', () => isolated(root => {
  const doc = fixture()
  doc.sections.push(r7Section())
  Object.assign(doc.sections.find(s => s.kind === 'diagram'), {
    source: 'flowchart LR\nweb["Application web"]\nstore["Base de données"]\nweb -->|lit| store',
  })
  const stderr = refusedBuild(root, doc)
  assert.match(stderr, /Diagram "ecosystem": Workflow \(process@1\) describes components .*use an architecture scene/)
}))

test('the kit records the pinned DS renderer and the page bundles no diagram engine', () => {
  const manifest = JSON.parse(readFileSync(join(kit, 'renderer-manifest.json'), 'utf8'))
  assert.deepEqual(manifest.diagramRenderer, { name: '@sentropic/design-system-elements', entry: './diagram-svg', version: '0.22.0' })
  const lock = JSON.parse(readFileSync(join(kit, 'package-lock.json'), 'utf8')).packages
  assert.equal(lock['node_modules/@sentropic/design-system-elements'].version, '0.22.0')
  assert.match(lock['node_modules/@sentropic/design-system-elements'].integrity, /^sha512-/)
  assert.equal(lock['node_modules/@sentropic/diagram-canvas'].version, '0.30.0')
  assert.match(lock['node_modules/@sentropic/diagram-canvas'].integrity, /^sha512-/)
  for (const asset of ['renderer.html', 'renderer-vue.html']) {
    assert.doesNotMatch(readFileSync(join(kit, asset), 'utf8'), /st-dossier__diagramViewport|layoutScene/, `${asset} draws no diagram itself`)
  }
})

test('the kit drawings are byte-identical to the DS renderDossierDiagramSvg', async () => {
  const { renderDossierDiagramSvg, layoutDiagramSvg, resolveDiagramScene } = await import('../focus-kit/diagram-views.mjs')
  const section = r7Section()
  const scene = resolveDiagramScene(section)
  const expected = renderDossierDiagramSvg({ id: section.id, alt: section.alt, scene })
  const actual = layoutDiagramSvg({ ...section, scene })
  for (const variant of ['narrow', 'wide']) {
    for (const state of ['expandedSvg', 'foldedSvg']) assert.equal(actual[variant][state], expected[variant][state], `${variant}.${state}`)
  }
})

test('artifact fragment keeps the Focus build provenance inside the body it publishes', () => isolated((root) => {
  const doc = fixture()
  const input = join(root, 'dossier.json'), frag = join(root, 'fragment.html')
  writeFileSync(input, JSON.stringify(doc))
  assert.equal(run(root, 'build', input, '-o', frag, '--target', 'artifact').status, 0)
  const fragment = readFileSync(frag, 'utf8')
  const markers = fragment.match(/<script type="application\/json" data-focus-document>/g) ?? []
  assert.equal(markers.length, 1, 'exactly one provenance payload, so the page reads one document')
  const payloadText = fragment.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1]
  const payload = JSON.parse(payloadText)
  assert.equal(payload.target, 'artifact')
  assert.equal(payload.build.rendererVersion, JSON.parse(readFileSync(join(kit, 'renderer-manifest.json'), 'utf8')).rendererVersion)
  assert.match(payload.build.documentDigest, /^sha256:[0-9a-f]{64}$/)
  assert.ok(payloadText.length > 0)
  assert.ok(fragment.length > 200_000)
}))

test('diagramGeometryDiagnostics guard refuses a narrow drawing whose card escapes its zone or viewBox (412 px check)', async () => {
  const { diagramGeometryDiagnostics, checkDiagramGeometry, FocusDiagramGateError, OWNER_NARROW_CHECK_WIDTH } = await import('../focus-kit/diagram-views.mjs')
  assert.equal(OWNER_NARROW_CHECK_WIDTH, 412)
  const overflowingDrawing = {
    svg: '<svg viewBox="0 0 390 400"></svg>',
    scene: {
      bounds: { x: 0, y: 0, width: 390, height: 400 },
      nodes: [
        { kind: 'zone', collapsed: false, occurrence: 'occurrence:e.zoneA', entity: 'entity:zoneA', rect: { x: 8, y: 8, width: 374, height: 220 } },
        { kind: 'card', collapsed: false, occurrence: 'occurrence:e.cardA', entity: 'entity:cardA', rect: { x: 460, y: 60, width: 352, height: 154 } },
      ],
      labels: [],
    },
    result: {
      status: 'laid-out',
      view: {
        groups: { 'group:zoneA': { occurrence: 'occurrence:e.zoneA' } },
        entityOccurrences: {
          'occurrence:e.zoneA': { id: 'occurrence:e.zoneA' },
          'occurrence:e.cardA': { id: 'occurrence:e.cardA', group: 'group:zoneA' },
        },
      },
    },
  }
  const diagnostics = diagramGeometryDiagnostics(overflowingDrawing)
  assert.ok(diagnostics.some(d => d.code === 'card-outside-zone'), `expected card-outside-zone, got ${JSON.stringify(diagnostics)}`)
  assert.throws(
    () => checkDiagramGeometry('site-enrolment', diagnostics, 390),
    error => error instanceof FocusDiagramGateError
      && error.code === 'diagram-geometry-overflow'
      && error.sectionId === 'site-enrolment'
      && /Diagram "site-enrolment"/.test(error.message)
      && /390 px/.test(error.message)
      && /412 px/.test(error.message)
      && /card-outside-zone/.test(error.message)
      && Array.isArray(error.diagnostics) && error.diagnostics.length > 0,
  )
})

test('sequence@1 and state@1 diagrams are accepted by h2a focus check and h2a focus build', () => isolated(root => {
  const doc = withR7()
  doc.sections.push(
    {
      kind: 'diagram',
      id: 'seq-exchange',
      targetRef: 'seq-exchange',
      syntax: 'mermaid',
      source: 'The embedded scene is authoritative.',
      alt: 'Le propriétaire interroge un agent et reçoit sa réponse.',
      scene: {
        documentId: 'document:seq-exchange',
        schemaVersion: { major: 1, minor: 1 },
        revision: 0,
        profileRefs: ['sequence@1'],
        typeDefinitions: {},
        ports: {},
        resources: {},
        extensions: [],
        entities: {
          'entity:owner': { id: 'entity:owner', profile: 'sequence@1', type: 'participant', attributes: { name: { kind: 'text', value: 'Propriétaire' }, kind: { kind: 'enum', value: 'actor' }, order: { kind: 'quantity', unit: 'index', value: 0 } } },
          'entity:agent': { id: 'entity:agent', profile: 'sequence@1', type: 'participant', attributes: { name: { kind: 'text', value: 'Agent' }, kind: { kind: 'enum', value: 'service' }, order: { kind: 'quantity', unit: 'index', value: 1 } } },
        },
        relations: {
          'relation:owner.agent': { id: 'relation:owner.agent', profile: 'sequence@1', type: 'message', endpoints: [{ role: 'from', target: 'entity:owner' }, { role: 'to', target: 'entity:agent' }], attributes: { label: { kind: 'text', value: 'Demande' }, kind: { kind: 'enum', value: 'sync' }, step: { kind: 'quantity', unit: 'index', value: 0 } } },
          'relation:agent.owner': { id: 'relation:agent.owner', profile: 'sequence@1', type: 'message', endpoints: [{ role: 'from', target: 'entity:agent' }, { role: 'to', target: 'entity:owner' }], attributes: { label: { kind: 'text', value: 'Réponse' }, kind: { kind: 'enum', value: 'return' }, step: { kind: 'quantity', unit: 'index', value: 1 } } },
        },
      },
    },
    {
      kind: 'diagram',
      id: 'state-lifecycle',
      targetRef: 'state-lifecycle',
      syntax: 'mermaid',
      source: 'The embedded scene is authoritative.',
      alt: 'Cycle de vie du dossier du brouillon à la clôture.',
      scene: {
        documentId: 'document:state-lifecycle',
        schemaVersion: { major: 1, minor: 1 },
        revision: 0,
        profileRefs: ['state@1'],
        typeDefinitions: {},
        ports: {},
        resources: {},
        extensions: [],
        entities: {
          'entity:draft': { id: 'entity:draft', profile: 'state@1', type: 'state', attributes: { name: { kind: 'text', value: 'Brouillon' }, kind: { kind: 'enum', value: 'initial' } } },
          'entity:open': { id: 'entity:open', profile: 'state@1', type: 'state', attributes: { name: { kind: 'text', value: 'Ouvert' }, kind: { kind: 'enum', value: 'normal' } } },
          'entity:closed': { id: 'entity:closed', profile: 'state@1', type: 'state', attributes: { name: { kind: 'text', value: 'Clôturé' }, kind: { kind: 'enum', value: 'final' } } },
        },
        relations: {
          'relation:draft.open': { id: 'relation:draft.open', profile: 'state@1', type: 'transition', endpoints: [{ role: 'source', target: 'entity:draft' }, { role: 'target', target: 'entity:open' }], attributes: { event: { kind: 'text', value: 'publier' }, kind: { kind: 'enum', value: 'normal' } } },
          'relation:open.closed': { id: 'relation:open.closed', profile: 'state@1', type: 'transition', endpoints: [{ role: 'source', target: 'entity:open' }, { role: 'target', target: 'entity:closed' }], attributes: { event: { kind: 'text', value: 'trancher' }, kind: { kind: 'enum', value: 'normal' } } },
        },
      },
    },
  )
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(doc))
  const checked = run(root, 'check', input)
  assert.equal(checked.status, 0, checked.stderr)
  const built = run(root, 'build', input, '-o', output)
  assert.equal(built.status, 0, built.stderr)
  const payload = embeddedPayload(readFileSync(output, 'utf8'))
  assert.match(payload.diagrams['seq-exchange'].wide.expandedSvg, /^<svg\b/)
  assert.match(payload.diagrams['seq-exchange'].narrow.expandedSvg, /^<svg\b/)
  assert.match(payload.diagrams['state-lifecycle'].wide.expandedSvg, /^<svg\b/)
  assert.match(payload.diagrams['state-lifecycle'].narrow.expandedSvg, /^<svg\b/)
}))

test('process@1 actor-to-actor exchange flow is refused and directs the author to sequence@1', () => isolated(root => {
  const doc = fixture()
  doc.sections.push(r7Section())
  Object.assign(doc.sections.find(s => s.kind === 'diagram'), {
    source: 'flowchart LR\nowner["Propriétaire"]\nagent["Agent"]\nowner -->|demande| agent\nagent -->|répond| owner',
  })
  const stderr = refusedBuild(root, doc)
  assert.match(stderr, /Diagram "ecosystem": Workflow \(process@1\) describes actor-to-actor exchanges.*use sequence@1/)
}))

test('R7 strict rule: container without kicker and subtitle is refused and shipped generators fill both', async () => {
  const { parityCorpus } = await import('../focus-kit/test/parity-corpus.mjs')
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  // Every generated parity dossier fills R7 zone kicker+subtitle and builds cleanly.
  for (const [name, doc] of Object.entries(parityCorpus())) {
    const diagram = doc.sections.find(s => s.kind === 'diagram')
    const pres = JSON.parse(diagram.scene.extensions.find(e => e.namespace === 'sentropic:diagram-presentation').source)
    for (const [id, ent] of Object.entries(diagram.scene.entities)) {
      if (ent.type === 'grouping' || ent.type === 'container') {
        assert.ok(pres.entities[id]?.text?.kicker?.trim(), `${name}: ${id} requires kicker`)
        assert.ok(pres.entities[id]?.text?.subtitle?.trim(), `${name}: ${id} requires subtitle`)
      }
    }
    assert.ok(buildFocusDossier(doc).includes('data-focus-document'), `${name} builds`)
  }
  // Stripping container kicker/subtitle triggers the R7 refusal.
  const fnv1a64 = (content) => {
    let hash = 0xcbf29ce484222325n
    for (const byte of new TextEncoder().encode(content)) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
    return `fnv1a64:${hash.toString(16).padStart(16, '0')}`
  }
  const missingZoneText = withR7(section => {
    const ext = section.scene.extensions.find(e => e.namespace === 'sentropic:diagram-presentation')
    const pres = JSON.parse(ext.source)
    delete pres.entities['entity:poste']
    ext.source = JSON.stringify(pres)
    ext.contentHash = fnv1a64(ext.source)
  })
  assert.throws(
    () => buildFocusDossier(missingZoneText),
    /R7 container occurrence:e\.poste requires non-empty kicker and subtitle text/,
  )
})

// FOCUS-DIAGRAM-UAT: a Mermaid diagram routed to the architecture renderer whose zones (subgraphs)
// form a pure chain of single-child subgraphs was painted as « ÉTAPE n » component cards, with no
// warning at all. The build gate now refuses it and points the author at a workflow diagram or a
// real architecture whose zones hold several components.
const fnv1a64Hash = (content) => {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(content)) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
  return `fnv1a64:${hash.toString(16).padStart(16, '0')}`
}
const zoneExtension = (namespace, payload) => {
  const source = JSON.stringify(payload)
  return { namespace, schemaVersion: '2', scope: { kind: 'document' }, validation: 'validated', contentHash: fnv1a64Hash(source), source }
}
// `zones: [{ key, title, children: [{ key, label, icon }] }]`, `links: [[sourceKey, targetKey]]` over child keys.
const zoneArchitectureSection = (zones, links) => {
  const section = r7Section()
  const presentation = { anatomy: 'v2', entities: {} }
  const hints = { vocabulary: 'ds-layout-hints@2', mode: 'stage-columns',
    grids: { root: { stage_columns: [], transverse_bands: [{ id: 'tier', items: [] }], cells: {} } } }
  section.id = 'zone-architecture'
  section.scene.entities = {}
  section.scene.relations = {}
  const childId = key => `entity:node-${key}`
  for (const { key, title, children } of zones) {
    const zone = `entity:zone-${key}`
    section.scene.entities[zone] = { id: zone, profile: 'archimate@2', type: 'grouping',
      attributes: { name: { kind: 'text', value: title }, aspect: { kind: 'enum', value: 'composite' } } }
    presentation.entities[zone] = { text: { kicker: 'Zone', title, subtitle: `${title} du dossier` } }
    hints.grids.root.stage_columns.push(key)
    hints.grids.root.transverse_bands[0].items.push(zone)
    hints.grids.root.cells[zone] = { column: key }
    for (const child of children) {
      const id = childId(child.key)
      section.scene.entities[id] = { id, profile: 'archimate@2', type: 'application-component',
        attributes: { name: { kind: 'text', value: child.label }, layer: { kind: 'enum', value: 'application' },
          aspect: { kind: 'enum', value: 'active' } } }
      section.scene.relations[`relation:contains-${child.key}`] = { id: `relation:contains-${child.key}`,
        profile: 'archimate@2', type: 'groupingContainment',
        endpoints: [{ role: 'parent', target: zone }, { role: 'child', target: id }], attributes: {} }
      presentation.entities[id] = { anatomy: 'v2', icon: child.icon, text: { kicker: 'Composant', body: child.label } }
    }
  }
  links.forEach(([from, to], index) => {
    section.scene.relations[`relation:serving-${index}`] = { id: `relation:serving-${index}`,
      profile: 'archimate@2', type: 'serving',
      endpoints: [{ role: 'source', target: childId(from) }, { role: 'target', target: childId(to) }], attributes: {} }
  })
  section.source = ['flowchart LR',
    ...zones.flatMap(({ key, title, children }) => [`subgraph ${key}["${title}"]`,
      ...children.map(child => ` node-${child.key}["${child.label}"]`), 'end']),
    ...links.map(([from, to]) => `node-${from} -->|sert| node-${to}`)].join('\n')
  section.scene.extensions = [zoneExtension('sentropic:diagram-presentation', presentation),
    zoneExtension('sentropic:ds-layout-hints', hints)]
  return section
}
const withDiagram = (section) => {
  const doc = fixture()
  doc.sections = doc.sections.map(s => s.kind === 'diagram' ? section : s)
  return doc
}
const chainZones = () => zoneArchitectureSection([
  { key: 'un', title: 'Recoit', children: [{ key: 'un-0', label: 'Recoit', icon: 'api' }] },
  { key: 'deux', title: 'Instruit', children: [{ key: 'deux-0', label: 'Instruit', icon: 'identity' }] },
  { key: 'trois', title: 'Notifie', children: [{ key: 'trois-0', label: 'Notifie', icon: 'web' }] },
], [['un-0', 'deux-0'], ['deux-0', 'trois-0']])
const splitZones = () => zoneArchitectureSection([
  { key: 'poste', title: 'Poste', children: [
    { key: 'nav', label: 'Navigateur', icon: 'web' }, { key: 'api', label: 'Passerelle', icon: 'api' }] },
  { key: 'donnees', title: 'Donnees', children: [
    { key: 'auth', label: 'Session', icon: 'identity' }, { key: 'store', label: 'Dossiers', icon: 'db' }] },
], [['api', 'nav'], ['auth', 'api'], ['api', 'store']])

test('a linear chain of single-child subgraphs is refused as architecture cards', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  assert.throws(() => buildFocusDossier(withDiagram(chainZones())), error =>
    error.code === 'linear_chain_as_architecture_cards'
      && /Diagram "zone-architecture"/.test(error.message)
      && /3 chained zones holding one step each/.test(error.message)
      && /author it as a workflow diagram/.test(error.message)
      && /named component/.test(error.message)
      && Array.isArray(error.diagnostics) && error.diagnostics[0]?.code === 'linear_chain_as_architecture_cards')
})

test('a real architecture whose two zones hold two components each still passes', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { diagramCards } = await import('../focus-kit/diagram-views.mjs')
  const payload = embeddedPayload(buildFocusDossier(withDiagram(splitZones())))
  assert.equal(payload.diagrams['zone-architecture'].narrow.width > 0, true)
  const cards = diagramCards(payload.diagrams['zone-architecture'].wide.expandedSvg)
  assert.deepEqual(new Set(cards.keys()), new Set(['entity:node-nav', 'entity:node-api', 'entity:node-auth', 'entity:node-store']))
})

test('the chain refusal stops the CLI build and preserves the previous dossier', () => isolated(root => {
  const stderr = refusedBuild(root, withDiagram(chainZones()))
  assert.match(stderr, /linear_chain_as_architecture_cards|chained zones holding one step/)
}))

// A workflow node with three or more exits must be declared as a decision shape ({...} rhombus).
const workflowScene = (declaredAsRhombus) => {
  const step = (id, name, kind) => ({ id: `entity:${id}`, profile: 'process@1', type: 'step',
    attributes: { name: { kind: 'text', value: name }, kind: { kind: 'enum', value: kind } } })
  const transition = (index, from, to) => ({ id: `relation:${index}`, profile: 'process@1', type: 'transition',
    endpoints: [{ role: 'source', target: `entity:${from}` }, { role: 'target', target: `entity:${to}` }], attributes: {} })
  return {
    documentId: 'document:workflow-branch', schemaVersion: { major: 1, minor: 1 }, revision: 0, profileRefs: ['process@1'],
    typeDefinitions: {}, ports: {}, resources: {}, extensions: [],
    entities: {
      'entity:triage': step('triage', 'Trie la demande', declaredAsRhombus ? 'decision' : 'task'),
      'entity:valide': step('valide', 'Valide la demande', 'task'),
      'entity:refuse': step('refuse', 'Refuse la demande', 'task'),
      'entity:differe': step('differe', 'Differe la demande', 'task'),
    },
    relations: {
      'relation:0': transition(0, 'triage', 'valide'),
      'relation:1': transition(1, 'triage', 'refuse'),
      'relation:2': transition(2, 'triage', 'differe'),
    },
  }
}
const workflowSection = (declaredAsRhombus) => ({
  kind: 'diagram', id: 'workflow-branch', targetRef: 'workflow-branch', syntax: 'mermaid',
  alt: 'Le tri oriente la demande vers trois suites.',
  source: declaredAsRhombus
    ? 'flowchart LR\ntriage{"Trie la demande"}\ntriage --> valide\ntriage --> refuse\ntriage --> differe'
    : 'flowchart LR\ntriage["Trie la demande"]\ntriage --> valide\ntriage --> refuse\ntriage --> differe',
  scene: workflowScene(declaredAsRhombus),
})

test('a workflow node with three exits that is not a decision shape warns without blocking', async () => {
  const { buildFocusDossierWithDiagnostics } = await import('../dist/focus-build.js')
  const { drawDiagram, resolveDiagramScene } = await import('../focus-kit/diagram-views.mjs')
  const outcome = buildFocusDossierWithDiagnostics(withDiagram(workflowSection(false)))
  assert.ok(outcome.html.includes('data-focus-document'), 'the dossier is still produced')
  assert.equal(outcome.warnings.length, 1)
  assert.match(outcome.warnings[0], /^workflow_branch_not_decision: /)
  assert.match(outcome.warnings[0], /entity:triage « Trie la demande »/)
  assert.match(outcome.warnings[0], /3 outgoing edges/)
  // The same node painted with the declared decision shape carries no warning and keeps the rhombus.
  const declared = workflowSection(true)
  const resolved = { ...declared, scene: resolveDiagramScene(declared) }
  assert.deepEqual(drawDiagram(resolved).warnings, [])
  assert.match(drawDiagram(resolved).drawing.wide.expandedSvg, /data-process-variant="decision"/)
})

test('the h2a focus build CLI prints the workflow branch warning on stderr and still builds', () => isolated(root => {
  const input = join(root, 'dossier.json'), output = join(root, 'decision.html')
  writeFileSync(input, JSON.stringify(withDiagram(workflowSection(false))))
  const built = run(root, 'build', input, '-o', output)
  assert.equal(built.status, 0, built.stderr)
  assert.match(built.stderr, /warning: workflow_branch_not_decision: .*entity:triage/)
}))

// Review r2, P0-1. The incident source is a plain Mermaid chain whose subgraphs hold one node each.
// The DS lowers such a diagram to `generic@1` (an untyped flowchart), so its zone members are
// workflow steps and are painted as « ÉTAPE » cards: the gate must refuse it on that evidence.
const mermaidZoneChain = () => ({
  kind: 'diagram', id: 'zone-architecture', targetRef: 'zone-architecture', syntax: 'mermaid',
  alt: 'Le parcours va de la reception a la notification.',
  source: ['flowchart LR', 'subgraph un["Recoit"]', ' a["Etape 1"]', 'end',
    'subgraph deux["Instruit"]', ' b["Etape 2"]', 'end', 'subgraph trois["Notifie"]', ' c["Etape 3"]', 'end',
    'a -->|sert| b', 'b -->|sert| c'].join('\n'),
})

test('P0-1: a Mermaid chain of single-node subgraphs is refused as a workflow', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { drawDiagram, resolveDiagramScene } = await import('../focus-kit/diagram-views.mjs')
  const section = mermaidZoneChain()
  const resolved = resolveDiagramScene(section)
  assert.deepEqual(resolved.profileRefs, ['generic@1'])
  assert.throws(() => drawDiagram({ ...section, scene: resolved }), error =>
    error.code === 'linear_chain_as_architecture_cards'
      && /Recoit » -> .*Instruit » -> .*Notifie »/.test(error.message)
      && /architecture cards, one card per step/.test(error.message))
  assert.throws(() => buildFocusDossier(withDiagram(mermaidZoneChain())), error =>
    error.code === 'linear_chain_as_architecture_cards')
})

// P0-2: a real three-layer architecture with one component per zone. The topology is a chain by
// construction, so the topology alone must not refuse it: the members are named as components.
test('P0-2: a real three-layer architecture with one component per zone passes', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { diagramCards } = await import('../focus-kit/diagram-views.mjs')
  const layered = zoneArchitectureSection([
    { key: 'bord', title: 'Bordure', children: [{ key: 'bord-0', label: 'Portail', icon: 'web' }] },
    { key: 'coeur', title: 'Coeur', children: [{ key: 'coeur-0', label: 'Moteur', icon: 'api' }] },
    { key: 'donnees', title: 'Donnees', children: [{ key: 'donnees-0', label: 'Entrepot', icon: 'db' }] },
  ], [['bord-0', 'coeur-0'], ['coeur-0', 'donnees-0']])
  const payload = embeddedPayload(buildFocusDossier(withDiagram(layered)))
  const cards = diagramCards(payload.diagrams['zone-architecture'].wide.expandedSvg)
  assert.deepEqual(new Set(cards.keys()),
    new Set(['entity:node-bord-0', 'entity:node-coeur-0', 'entity:node-donnees-0']))
})

// P0-3: the members are counted from the source subgraphs, not only from containment relations, so
// a second node declared in a zone whitens nothing.
test('P0-3: a subgraph member without containment does not whiten the chain', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const membered = mermaidZoneChain()
  membered.source = membered.source.replace(' a["Etape 1"]', ' a["Etape 1"]\n palette["Palette"]')
  assert.throws(() => buildFocusDossier(withDiagram(membered)), error =>
    error.code === 'linear_chain_as_architecture_cards')
})

// P1-4: the refusal names the rendering this gate really refuses (« ÉTAPE » cards for an untyped
// Mermaid flowchart), not one the path never paints.
test('P1-4: the refusal names the real rendering of the refused scene', async () => {
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { layoutDiagramSvg, resolveDiagramScene } = await import('../focus-kit/diagram-views.mjs')
  const section = mermaidZoneChain()
  const painted = layoutDiagramSvg({ ...section, scene: resolveDiagramScene(section) }).wide.expandedSvg
  assert.match(painted, /ÉTAPE/u, 'the refused scene really paints ÉTAPE cards')
  assert.throws(() => buildFocusDossier(withDiagram(mermaidZoneChain())), error =>
    /« ÉTAPE » kicker/.test(error.message))
})
