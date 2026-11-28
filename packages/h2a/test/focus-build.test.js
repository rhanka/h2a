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
const fixture = () => JSON.parse(readFileSync(join(kit, 'dossier.template.json'), 'utf8'))
const isolated = (fn) => {
  const root = mkdtempSync(join(tmpdir(), 'focus-build-'))
  try { return fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const run = (root, ...args) => spawnSync(process.execPath, [bin, 'focus', ...args], {
  cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root,
    XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, 'store') },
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
  assert.ok(refused.issues.some(issue => issue.code === 'cell_max_60_words' && issue.message.includes('found 71 words')))
  writeFileSync(input, JSON.stringify(oversized))
  const rejected = run(root, 'build', input, '-o', output)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /cell_max_60_words/)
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
  assert.match(embedded.document.sections.find(s => s.kind === 'diagram').source, /^flowchart LR/)
  writeFileSync(input, JSON.stringify(embedded.document))
  assert.equal(run(root, 'build', input, '-o', output).status, 0, 'the embedded canonical document can be rebuilt')
  assert.match(html, /ds-diagram-svg/)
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
  assert.match(diagram.source, /^flowchart LR\n/)
  for (const entity of Object.values(scene.entities)) assert.ok(diagram.source.includes(entity.attributes.name.value))
  assert.doesNotMatch(diagram.source, /ecosystem:overview/)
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
      assert.match(result.stderr, /Unsupported diagram-core document/, name)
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
  assert.match(result.stderr, /Reference diagram "architecture" \(GanttChart -> engram:diag-lot-map\) requires a host diagramResolver; offline portable bundles support inline diagrams only/)
  assert.equal(readFileSync(output, 'utf8'), 'previous portable bundle')
}))

test('A24: focus-kit schema copies match packages/focus/schemas and renderer.html sha256 stays unchanged', () => {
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
  assert.doesNotMatch(fragment, /<!doctype/i)
  assert.doesNotMatch(fragment, /<html[\s>]/i)
  assert.doesNotMatch(fragment, /<head[\s>]/i)
  assert.doesNotMatch(fragment, /<\/head>/i)
  assert.doesNotMatch(fragment, /<body[\s>]/i)
  assert.doesNotMatch(fragment, /<\/body>/i)
  assert.doesNotMatch(fragment, /<\/html>/i)
  assert.doesNotMatch(fragment, /Content-Security-Policy/)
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
  assert.doesNotMatch(fragment, /<!doctype/i)
  assert.doesNotMatch(fragment, /Content-Security-Policy/)
  assert.match(fragment, /nouvel onglet/)
  assert.match(fragment, /target="_blank"/)
  const payload = JSON.parse(fragment.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  assert.equal(payload.target, 'artifact')
  assert.ok(payload.document.sources.length > 0)
}))

test('artifact-shared CLI writes only the dossier and relative Focus engine references', () => isolated((root) => {
  const doc = fixture()
  doc.provenance.source += ' <review> & notes\u2028  continued'
  const input = join(root, 'dossier.json'), output = join(root, 'shared.html')
  writeFileSync(input, JSON.stringify(doc))
  const built = run(root, 'build', input, '--target', 'artifact-shared', '-o', output)
  assert.equal(built.status, 0, built.stderr)
  const html = readFileSync(output, 'utf8')
  assert.deepEqual(JSON.parse(html.match(/data-focus-document[^>]*>([\s\S]*?)<\/script>/)[1]), doc)
  assert.match(html, /data-focus-renderer-sha256="[a-f0-9]{64}"/)
  assert.match(html, /type="module" src="\.\/focus-engine\/start\.js"/)
  assert.doesNotMatch(html, /<style>|<svg\b|<script>/i)
  const incompatible = run(root, 'build', input, '-o', output, '--target', 'artifact-shared', '--renderer', 'vue')
  assert.equal(incompatible.status, 1)
  assert.match(incompatible.stderr, /Svelte/)
  assert.equal(readFileSync(output, 'utf8'), html)
}))

test('kit CSS keeps diagrams at natural size, DS container width, measured per-diagram variant and semantic fallbacks', () => {
  const css = readFileSync(join(kit, 'src/style.css'), 'utf8')
  const diagramRule = css.match(/\.ds-diagram-svg\s*\{([\s\S]*?)\}/)
  assert.ok(diagramRule, 'ds-diagram-svg rule must exist')
  assert.match(diagramRule[1], /width\s*:\s*auto/)
  assert.match(diagramRule[1], /max-width\s*:\s*100%/)
  assert.match(diagramRule[1], /margin\s*:\s*0\s+auto/)
  assert.doesNotMatch(diagramRule[1], /(?:^|[{;\s])width\s*:\s*100%/)
  const mainRule = css.match(/(^|\n)main\s*\{([\s\S]*?)\}/)
  assert.ok(mainRule, 'main rule must exist')
  // The DS Container owns the width and the single side gutter: main only centers and pads vertically.
  assert.doesNotMatch(mainRule[2], /max-width/)
  assert.doesNotMatch(mainRule[2], /--st-container-lg/)
  assert.doesNotMatch(mainRule[2], /--st-spacing-4/)
  assert.match(mainRule[2], /padding-block/)
  assert.doesNotMatch(mainRule[2], /72rem/)
  assert.match(css, /\.ds-diagram-stage\[data-active="wide"\]/)
  assert.match(css, /\.ds-diagram-stage\[data-active="narrow"\]/)
  assert.doesNotMatch(css, /1199px/)
  assert.doesNotMatch(css, /599px/)
  const bare = [...css.matchAll(/var\(--st-semantic-[a-z-]+\)/g)].map(m => m[0])
  assert.deepEqual(bare, [], `semantic vars without fallback: ${[...new Set(bare)].join(', ')}`)
  // The built portable bundle carries the same fixes.
  const bundle = readFileSync(join(kit, 'renderer.html'), 'utf8')
  const style = bundle.match(/<style>([\s\S]*?)<\/style>/)[1]
  assert.match(style, /\.ds-diagram-svg\{[^}]*width:auto[^}]*max-width:100%/)
  assert.ok(!/\.ds-diagram-svg\{[^}]*(?:^|[;{])width:100%/.test(style))
  assert.ok(style.includes('data-active'))
  assert.ok(!style.includes('599px'))
  assert.ok(!style.includes('1199px'))
  // The rebuilt bundle carries the single-gutter main rule (no max-width, no side padding on main).
  assert.ok(/main\{margin:auto;padding-block:1rem 2rem\}/.test(style), 'bundle main rule has no double gutter')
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
      assert.doesNotMatch(outsideThemeStyle, /<!doctype|<html[\s>]|<head[\s>]|<\/head>|<body[\s>]|<\/body>|<\/html>|Content-Security-Policy/i)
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
    assert.doesNotMatch(frag, /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]|Content-Security-Policy/i)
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

test('Lot 1: buildFocusDossierWithDiagnostics, linear_chain_as_architecture_cards cycle-free predicate, D2 A workflow default & stable relation IDs', async () => {
  const { buildFocusDossierWithDiagnostics } = await import('../dist/focus-build.js')
  const baseFlow = (edges, extra = {}) => {
    const doc = fixture()
    Object.assign(doc.sections.find(s => s.kind === 'diagram'), {
      alt: 'Enchaînement des étapes principales du traitement.',
      source: [
        'flowchart LR',
        's1["Réception"]',
        's2["Tri"]',
        's3["Revue"]',
        's4["Validation"]',
        's5["Archive"]',
        ...edges,
      ].join('\n'),
      ...extra,
    })
    return doc
  }

  // 1. Default untyped flowchart -> process@1 (D2 A), stable relation:<from>.<to> IDs (.2/.3 parallel), 0 warnings.
  const wfDoc = baseFlow([
    's1 -->|brut| s2',
    's2 -->|qualifié| s3',
    's3 -->|conforme| s4',
    's4 -->|validé| s5',
    's4 -->|copie| s5',
  ])
  const wfOut = buildFocusDossierWithDiagnostics(wfDoc)
  assert.deepEqual(wfOut.warnings, [])
  const wfPayload = JSON.parse(wfOut.html.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  const wfSection = wfPayload.document.sections.find(s => s.kind === 'diagram')
  assert.equal(wfSection.scene.profileRefs[0], 'process@1')
  assert.deepEqual(Object.keys(wfSection.scene.relations), [
    'relation:s1.s2',
    'relation:s2.s3',
    'relation:s3.s4',
    'relation:s4.s5',
    'relation:s4.s5.2',
  ])
  assert.equal(wfPayload.diagrams[wfSection.id].profile, 'process@1')
  assert.match(wfPayload.diagrams[wfSection.id].processTable ?? '', /<details class="st-diagramProcessTable">/)

  // 2. Opt-out diagramType: "architecture" on a 5-step linear chain emits exact §2.1 B warning & CLI exits 0 on stderr.
  const archChainDoc = baseFlow([
    's1 -->|brut| s2',
    's2 -->|qualifié| s3',
    's3 -->|conforme| s4',
    's4 -->|validé| s5',
  ], { diagramType: 'architecture' })
  const archChainOut = buildFocusDossierWithDiagnostics(archChainDoc)
  assert.deepEqual(archChainOut.warnings, [
    'linear_chain_as_architecture_cards: ecosystem (5 nodes, 0 containers) — set diagramType "workflow" if this describes a process',
  ])
  isolated(root => {
    const input = join(root, 'chain.json'), output = join(root, 'chain.html')
    writeFileSync(input, JSON.stringify(archChainDoc))
    const cli = run(root, 'build', input, '-o', output)
    assert.equal(cli.status, 0, cli.stderr)
    assert.match(cli.stderr, /h2a focus build: warning: linear_chain_as_architecture_cards: ecosystem \(5 nodes, 0 containers\)/)
  })

  // 3. §2.1 B cycle-free predicate: [s1 -> s2] + [s3 -> s4 -> s5 -> s3] has 5 nodes, 4..5 links, zero containers -> 0 warnings!
  const cycleDoc = baseFlow([
    's1 -->|init| s2',
    's3 -->|boucle| s4',
    's4 -->|retour| s5',
    's5 -->|relance| s3',
  ], { diagramType: 'architecture' })
  assert.deepEqual(buildFocusDossierWithDiagnostics(cycleDoc).warnings, [])

  // 4. Branching, 2-node, and container generic@1 scenes produce 0 linear-chain warnings; grandfathered generic@1 linear chain warns.
  const branchDoc = baseFlow([
    's1 -->|a| s2',
    's2 -->|b| s3',
    's2 -->|c| s4',
    's4 -->|d| s5',
  ], { diagramType: 'architecture' })
  assert.deepEqual(buildFocusDossierWithDiagnostics(branchDoc).warnings, [])

  const grandfatheredLinear = fixture()
  grandfatheredLinear.sections.find(s => s.kind === 'diagram').scene = {
    documentId: 'document:gf',
    schemaVersion: { major: 1, minor: 1 },
    revision: 0,
    profileRefs: ['generic@1'],
    typeDefinitions: {},
    entities: {
      'entity:a': { id: 'entity:a', profile: 'generic@1', type: 'node', attributes: { name: { kind: 'text', value: 'Un' } } },
      'entity:b': { id: 'entity:b', profile: 'generic@1', type: 'node', attributes: { name: { kind: 'text', value: 'Deux' } } },
      'entity:c': { id: 'entity:c', profile: 'generic@1', type: 'node', attributes: { name: { kind: 'text', value: 'Trois' } } },
    },
    relations: {
      'relation:a.b': { id: 'relation:a.b', profile: 'generic@1', type: 'link', endpoints: [{ role: 'source', target: 'entity:a' }, { role: 'target', target: 'entity:b' }], attributes: { label: { kind: 'text', value: 'vers' } } },
      'relation:b.c': { id: 'relation:b.c', profile: 'generic@1', type: 'link', endpoints: [{ role: 'source', target: 'entity:b' }, { role: 'target', target: 'entity:c' }], attributes: { label: { kind: 'text', value: 'vers' } } },
    },
    ports: {},
    resources: {},
    extensions: [],
  }
  assert.deepEqual(buildFocusDossierWithDiagnostics(grandfatheredLinear).warnings, [
    'linear_chain_as_architecture_cards: ecosystem (3 nodes, 0 containers) — set diagramType "workflow" if this describes a process',
  ])

  // 5. Future diagramType enum values validate cleanly in @sentropic/focus schema and fail explicitly in Lot 1 offline builder.
  const erdDoc = baseFlow(['s1 -->|a| s2'], { diagramType: 'erd' })
  assert.throws(() => buildFocusDossierWithDiagnostics(erdDoc), /diagramType "erd" is not supported by the offline Focus builder in Lot 1/)
})

test('Lot 1: anonymized + root-cause lock, focus-views/1 frozen bytes non-regression, identical Svelte/Vue pins and bundle size ceiling', async () => {
  const {
    focusSceneRegistry,
    focusSceneBindings,
    foldableGenericProfile,
    layoutScene,
    renderZoneSvg,
    cardLineMeasurer,
    sceneCardMeasure,
    defaultCardMeasure,
  } = await import('../focus-kit/diagram-views.mjs')
  const { buildFocusDossier } = await import('../dist/focus-build.js')
  const { canonicalJson } = await import('@sentropic/focus/editing')
  const { validateFocusViewsDocument } = await import('@sentropic/focus/artifact')
  const { gzipSync } = await import('node:zlib')
  const measureLines = cardLineMeasurer(sceneCardMeasure(defaultCardMeasure))

  // Part A: Anonymized reproduction of the `+` glyph root cause (containers in generic@1 vs flat steps in process@1).
  assert.equal(foldableGenericProfile.entityTypes.find(t => t.id === 'container')?.container, true)
  const zoneFolded = renderZoneSvg(
    { entityId: 'entity:stage', title: 'Étape 1', kicker: 'Phase', collapsed: true, toggleLabel: 'Déplier : Étape 1' },
    { children: [] },
  )
  assert.equal(zoneFolded.kind, 'rendered')
  assert.match(zoneFolded.svg, /data-toggle="true" data-collapsed="true"/, 'collapsed generic@1 containers emit the + glyph toggle')
  assert.match(zoneFolded.svg, /M 16 9 V 23/, '+ glyph vertical arm present when collapsed container is rendered')

  const tkmProcessDoc = fixture()
  Object.assign(tkmProcessDoc.sections.find(s => s.kind === 'diagram'), {
    diagramType: 'workflow',
    alt: 'Cinq étapes anonymisées du circuit d’analyse.',
    source: [
      'flowchart LR',
      's1["Étape 1 · Collecte"]',
      's2["Étape 2 · Préparation"]',
      's3["Étape 3 · Mesure"]',
      's4["Étape 4 · Vérification"]',
      's5["Étape 5 · Livraison"]',
      's1 -->|entrée| s2',
      's2 -->|lot| s3',
      's3 -->|résultat| s4',
      's4 -->|rapport| s5',
    ].join('\n'),
  })
  const builtProcess = buildFocusDossier(tkmProcessDoc)
  const payload = JSON.parse(builtProcess.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/)[1])
  const d = Object.values(payload.diagrams)[0]
  assert.equal(d.profile, 'process@1')
  assert.doesNotMatch(d.wide.svg, /data-toggle|st-diagramCard-toggle|st-diagramCard-icon/)
  assert.doesNotMatch(d.narrow.svg, /data-toggle|st-diagramCard-toggle|st-diagramCard-icon/)

  // Part B: Non-regression on frozen focus-views/1 (kit 0.5.0 companion captured from @sentropic/design-system-elements@0.3.3 + @sentropic/diagram-canvas@0.5.0 over origin/main inputs).
  const { createHash } = await import('node:crypto')
  const { renderDossierDiagram } = await import('../focus-kit/diagram-views.mjs')
  const { DiagramViewRefusalError } = await import('../dist/focus-build.js')
  const ecoScenes = JSON.parse(readFileSync(join(kit, 'ecosystem.json'), 'utf8')).scenes
  const genericContainers = JSON.parse(readFileSync(join(kit, '../../focus/tests/diagram-core-generic.fixture.json'), 'utf8'))
  const frozenViewsPath = new URL('./fixtures/focus-views-0.5.0.frozen.json', import.meta.url)
  const frozenViewsCompanion = JSON.parse(readFileSync(frozenViewsPath, 'utf8'))
  assert.equal(
    createHash('sha256').update(canonicalJson(frozenViewsCompanion)).digest('hex'),
    '662dcb830e735b1171e8d0982a4b9e02b78a28eb5e48dda6913bee036c5424fb',
    'frozen kit 0.5.0 focus-views/1 fixture digest must stay pinned',
  )
  assert.equal(canonicalJson(frozenViewsCompanion.diagrams['models-map'].scene), canonicalJson(ecoScenes.models.document))
  assert.equal(canonicalJson(frozenViewsCompanion.diagrams['overview-map'].scene), canonicalJson(ecoScenes.overview.document))
  assert.equal(canonicalJson(frozenViewsCompanion.diagrams['nested-containers'].scene), canonicalJson(genericContainers))

  const computeViews = (scene) => {
    const entities = Object.fromEntries(Object.values(scene.entities).map(e => [
      `occurrence:e.${e.id.slice(7)}`,
      { form: e.type === 'container' ? 'container' : 'card', text: { title: e.attributes.name.value } },
    ]))
    const containers = Object.entries(entities).filter(([, v]) => v.form === 'container').map(([k]) => k)
    const baseInput = {
      document: scene,
      registry: focusSceneRegistry,
      bindings: focusSceneBindings,
      presentation: { contractPin: { id: 'diagram-presentation', version: '1', contentDigest: '74dadb9c31fff7653ca31692d8db3cfea782baea8d9268a3c20982ea8ab0aeae' }, entities, legends: {}, categoryTokens: [] },
      measureLines,
      containers,
    }
    const expanded = layoutScene({ ...baseInput, collapsed: [] })
    const folded = containers.length === 0 ? expanded : layoutScene({ ...baseInput, collapsed: containers })
    assert.equal(expanded.status, 'laid-out')
    assert.equal(folded.status, 'laid-out')
    return { expanded: expanded.view, folded: folded.view }
  }
  assert.equal(validateFocusViewsDocument(frozenViewsCompanion).ok, true)
  for (const [id, entry] of Object.entries(frozenViewsCompanion.diagrams)) {
    const recomputed = computeViews(entry.scene)
    assert.equal(canonicalJson(recomputed.expanded), canonicalJson(entry.views.expanded), `${id}: expanded view byte-identical to frozen 0.5.0`)
    assert.equal(canonicalJson(recomputed.folded), canonicalJson(entry.views.folded), `${id}: folded view byte-identical to frozen 0.5.0`)
  }
  assert.notEqual(
    canonicalJson(frozenViewsCompanion.diagrams['nested-containers'].views.folded),
    canonicalJson(frozenViewsCompanion.diagrams['nested-containers'].views.expanded),
    'nested generic@1 container folding stays active',
  )

  // Part B2 (B-3 lock): layout refusal inside renderSceneSvg must surface structured diagnostics via layoutScene (never ReferenceError).
  const processRefusal = renderDossierDiagram(payload.document.sections.find(s => s.kind === 'diagram').scene, { targetWidth: 0 })
  assert.equal(processRefusal.kind, 'refused')
  assert.equal(processRefusal.diagnostics[0]?.code, 'target-width-invalid')
  const docWithUnsupportedRel = fixture()
  docWithUnsupportedRel.sections.find(s => s.kind === 'diagram').scene = {
    documentId: 'document:assoc-refusal',
    schemaVersion: { major: 1, minor: 1 },
    revision: 0,
    profileRefs: ['generic@1'],
    typeDefinitions: {},
    entities: {
      'entity:a': { id: 'entity:a', profile: 'generic@1', type: 'node', attributes: { name: { kind: 'text', value: 'Service A' } } },
      'entity:b': { id: 'entity:b', profile: 'generic@1', type: 'node', attributes: { name: { kind: 'text', value: 'Service B' } } },
    },
    relations: {
      'relation:a.b': {
        id: 'relation:a.b',
        profile: 'generic@1',
        type: 'association',
        endpoints: [{ role: 'member', target: 'entity:a' }, { role: 'member', target: 'entity:b' }],
        attributes: { label: { kind: 'text', value: 'relates' } },
      },
    },
    ports: {},
    resources: {},
    extensions: [],
  }
  assert.throws(
    () => buildFocusDossier(docWithUnsupportedRel),
    (err) => err instanceof DiagramViewRefusalError && err.diagnostics.some(diag => diag.code === 'relation-type-unsupported'),
  )

  // Part C: Identical pins across Svelte and Vue focus-kit packages, plus offline gzipped bundle size checks.
  const sveltePkg = JSON.parse(readFileSync(join(kit, 'package.json'), 'utf8'))
  const vuePkg = JSON.parse(readFileSync(join(kit, 'vue/package.json'), 'utf8'))
  for (const dep of ['@sentropic/diagram-core', '@sentropic/diagram-canvas', '@sentropic/design-system-themes', '@sentropic/design-system-tokens']) {
    assert.equal(sveltePkg.dependencies[dep], vuePkg.dependencies[dep], `exact pin match required for ${dep}`)
    assert.match(sveltePkg.dependencies[dep], /^\d+\.\d+\.\d+(?:-[\w.]+)?$/)
  }
  const viewsGzipBytes = gzipSync(readFileSync(join(kit, 'diagram-views.mjs')), { level: 9 }).byteLength
  assert.ok(viewsGzipBytes > 0 && viewsGzipBytes <= 153_600, `diagram-views.mjs gzip ${viewsGzipBytes} must stay <= 150 KiB (153600 bytes)`)
  const rendererGzipBytes = gzipSync(readFileSync(join(kit, 'renderer.html')), { level: 9 }).byteLength
  assert.ok(rendererGzipBytes > 0 && rendererGzipBytes <= 215_000, `renderer.html gzip ${rendererGzipBytes} stays bounded (carries afafccd3 client fallback)`)
})
