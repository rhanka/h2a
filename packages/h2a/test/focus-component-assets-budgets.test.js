import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  FOCUS_DOSSIER_COMPONENTS_CONTRACT,
  buildFocusArtifactManifest,
  canonicalJsonBytes,
  canonicalJsonString,
  checkFocusArtifact,
  checkStandaloneArtifact,
  digestBytes,
  validateFocusArtifactManifest,
} from '../../focus/dist/artifact/index.js';
import { verifyContractSnapshot } from '../../focus/dist/contract-snapshot/index.js';
import { validateDecisionDossierDocument } from '../../focus/dist/validation/index.js';
import { buildFocusDossierWithDiagnostics, buildFocusReleaseBundle, readFocusTemplateJson } from '../dist/focus-build.js';

const enc = (s) => new TextEncoder().encode(s);
const toBytes = (v) => enc(JSON.stringify(v));
const jcsDigest = (v) => digestBytes(canonicalJsonBytes(v));
const opaque = (tag) => `sha256:${createHash('sha256').update(tag).digest('hex')}`;

function buildSnapshot() {
  const defs = [
    {
      id: 'Card', adapterDigest: opaque('adapter:Card'), status: 'admissible', reason: 'Declarative content',
      propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 160 } }, required: ['title'] },
      slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }],
    },
    {
      id: 'DataTable', adapterDigest: opaque('adapter:DataTable'), status: 'admissible-with-actions', reason: 'Sort and filter',
      propsSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          columns: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 } },
          rows: { type: 'array', maxItems: 1000, items: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } } },
        },
        required: ['columns', 'rows'],
      },
      signals: [
        { name: 'query', bind: 'filter', schema: { type: 'string', maxLength: 256 } },
        { name: 'sortOrder', bind: 'sort', schema: { type: 'object', additionalProperties: false, properties: { column: { type: 'string', minLength: 1, maxLength: 64 }, direction: { enum: ['asc', 'desc'] } }, required: ['column', 'direction'] } },
      ],
      events: [
        { name: 'filter', payloadSchema: { type: 'string', maxLength: 256 }, actions: [{ action: 'filter', state: 'query' }] },
        { name: 'sort', payloadSchema: { type: 'object', additionalProperties: false, properties: { column: { type: 'string', minLength: 1, maxLength: 64 }, direction: { enum: ['asc', 'desc'] } }, required: ['column', 'direction'] }, actions: [{ action: 'sort', state: 'sortOrder' }] },
      ],
      checks: [
        { kind: 'member', value: '/props/state/sortOrder/column', array: '/props/values/columns' },
        { kind: 'rowWidth', rows: '/props/values/rows', columns: '/props/values/columns' },
        { kind: 'unique', path: '/props/values/columns' },
      ],
    },
    {
      id: 'Tabs', adapterDigest: opaque('adapter:Tabs'), status: 'admissible-with-actions', reason: 'Active tab',
      propsSchema: { type: 'object', additionalProperties: false, properties: { labels: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 80 } } }, required: ['labels'] },
      slots: [{ name: 'panels', min: 1, max: 8, children: ['Card', 'DataTable', 'Tag', 'Tile'], text: false }],
      signals: [{ name: 'active', bind: 'activeTab', schema: { type: 'integer', minimum: 0, maximum: 7 } }],
      events: [{ name: 'tab-change', payloadSchema: { type: 'integer', minimum: 0, maximum: 7 }, actions: [{ action: 'set', state: 'active' }] }],
      checks: [
        { kind: 'index', value: '/props/state/active', array: '/slots/panels' },
        { kind: 'sameLength', left: '/props/values/labels', right: '/slots/panels' },
      ],
    },
    {
      id: 'Tag', adapterDigest: opaque('adapter:Tag'), status: 'admissible', reason: 'Label',
      propsSchema: { type: 'object', additionalProperties: false, properties: { label: { type: 'string', minLength: 1, maxLength: 80 } }, required: ['label'] },
    },
    {
      id: 'Tile', adapterDigest: opaque('adapter:Tile'), status: 'admissible', reason: 'Tile with local asset',
      propsSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 160 },
          image: { type: 'object', additionalProperties: false, properties: { assetId: { type: 'string', maxLength: 128 } }, required: ['assetId'] },
        },
        required: ['title'],
      },
      assetProps: [{ path: '/props/values/image', mediaTypes: ['image/png', 'image/webp'] }],
    },
  ];
  const contracts = defs.map((d) => ({ ...d, contractDigest: jcsDigest(d) }));
  const body = { format: 'ds-contract-snapshot/v1', id: 'sentropic.focus.preact', version: '1.0.0', runtimeDigest: opaque('runtime'), contracts };
  const snapshotDigest = jcsDigest(body);
  const ref = { id: body.id, version: body.version, digest: snapshotDigest };
  const D = Object.fromEntries(contracts.map((c) => [c.id, c.contractDigest]));
  return { snapshot: { ...body, snapshotDigest }, ref, policy: { approvedSnapshots: [ref] }, D };
}

const { snapshot, ref, policy, D } = buildSnapshot();
const inventory = {
  format: 'focus-asset-inventory/v1',
  assets: [{ id: 'summary-image', mediaType: 'image/png', file: 'summary-image.png', digest: opaque('asset:summary-image') }],
};

const demoDossier = () => ({
  ref: 'dossier:demo-h6-h7', subject: 'demo-h6-h7', title: 'Demo H6/H7', hash: 'demo-h6', cursor: 'c1',
  schemaVersion: 2.1, contractSnapshot: ref,
  sections: [
    {
      kind: 'component', id: 'card-1', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Decision' } },
      slots: { body: ['Overview.', { kind: 'component', id: 'tag-1', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Draft' } } }] },
    },
    { kind: 'component', id: 'tile-1', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'Coverage', image: { assetId: 'summary-image' } } } },
    {
      kind: 'component', id: 'dt-1', component: 'DataTable', contractDigest: D.DataTable,
      props: {
        values: { columns: ['Option', 'Cost'], rows: [['Standalone', 'Low'], ['Hosted', 'High']] },
        state: { query: '', sortOrder: { column: 'Option', direction: 'asc' } },
        on: { sort: { action: 'sort', state: 'sortOrder', value: { from: 'event' } } },
      },
    },
    {
      kind: 'component', id: 'tabs-1', component: 'Tabs', contractDigest: D.Tabs,
      props: { values: { labels: ['A'] }, state: { active: 0 }, on: { 'tab-change': { action: 'set', state: 'active', value: { from: 'event' } } } },
      slots: { panels: [{ kind: 'component', id: 'card-panel', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Panel A' } } }] },
    },
  ],
  interactions: [], provenance: { source: 'example:demo', readAt: '2026-01-01T00:00:00Z' },
  amendmentTrace: [], sources: [], citations: [], evidenceGroups: [], annexes: [],
});

test('F1-H7: exact manifest projection passes dossier.demo.json and refuses cross-check mutations and 1 048 577-byte manifest', () => {
  const doc = demoDossier();
  const checked = checkFocusArtifact(doc, { contractSnapshot: snapshot, assetInventory: inventory, skipReadability: true });
  assert.equal(checked.ok, true);

  const manifest = buildFocusArtifactManifest({
    document: checked.document,
    renderer: { name: 'r', version: '1', entry: 'renderer.html', digest: opaque('r'), files: [], capabilities: [] },
    validator: { name: 'v', version: '1', digest: opaque('v') },
    generator: { name: 'g', version: '1' },
    createdAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(manifest.contract, FOCUS_DOSSIER_COMPONENTS_CONTRACT);
  assert.deepEqual(manifest.components, [
    { id: 'Card', contractDigest: D.Card },
    { id: 'DataTable', contractDigest: D.DataTable },
    { id: 'Tabs', contractDigest: D.Tabs },
    { id: 'Tag', contractDigest: D.Tag },
    { id: 'Tile', contractDigest: D.Tile },
  ]);

  // Cross-checks refused
  assert.throws(() => verifyContractSnapshot(toBytes(snapshot), toBytes(doc), toBytes({
    contractSnapshot: ref,
    components: manifest.components.map((c) => (c.id === 'DataTable' ? { id: 'DataTable', contractDigest: D.Tabs } : c)),
  }), policy), { message: 'MANIFEST_DIGEST_MISMATCH' });
  assert.throws(() => verifyContractSnapshot(toBytes(snapshot), toBytes(doc), toBytes({ contractSnapshot: ref, components: [] }), policy), { message: 'MANIFEST_COMPONENT_MISSING' });
  assert.throws(() => verifyContractSnapshot(toBytes(snapshot), toBytes(doc), toBytes({ contractSnapshot: ref, components: [manifest.components[0], manifest.components[0]] }), policy));

  // 1 048 577 bytes refused
  const raw = canonicalJsonString(manifest);
  const over = enc(raw + ' '.repeat(1_048_577 - enc(raw).byteLength));
  assert.equal(over.byteLength, 1_048_577);
  const overRes = validateFocusArtifactManifest(over, { document: checked.document });
  assert.equal(overRes.ok, false);
});

test('F1-H6/H7: large standalone HTML artifact is accepted with its size reported and verified offline', () => {
  const base = readFocusTemplateJson('evidence');
  const bigDoc = {
    ...base,
    annexes: [
      ...base.annexes,
      {
        id: 'annex-large-size-report',
        title: 'Annexe volumineuse',
        summary: 'Exemple fictif mesurant la taille sans plafond.',
        blocks: [{ kind: 'code', language: 'text', text: 'ligne-fictive-mesure-taille\n'.repeat(45_000) }],
        backRefs: ['context'],
      },
    ],
  };
  const outcome = buildFocusDossierWithDiagnostics(bigDoc);
  assert.ok(outcome.bytes > 1_200_000, `expected > 1.2 MB standalone HTML, got ${outcome.bytes}`);
  assert.equal(outcome.bytes, Buffer.byteLength(outcome.html, 'utf8'));
  const check = checkStandaloneArtifact(outcome.html);
  assert.equal(check.ok, true);
  assert.equal(check.bytes, outcome.bytes);

  const bundle = buildFocusReleaseBundle(bigDoc, { includeHtml: true, includeArtifact: false });
  assert.equal(bundle.htmlBytes, outcome.bytes);
});

test('F1-H6: local asset inventory and document budgets enforced before rendering', () => {
  const ok = validateDecisionDossierDocument(demoDossier(), { contractSnapshot: snapshot, assetInventory: inventory });
  assert.equal(ok.ok, true);

  const badText = demoDossier();
  badText.sections[0].slots.body[0] = 'x'.repeat(4_097);
  const resText = validateDecisionDossierDocument(badText, { contractSnapshot: snapshot, assetInventory: inventory });
  assert.equal(resText.ok, false);
  assert.ok(resText.issues.some((i) => i.code === 'LIMIT_SLOT_TEXT'));
});

test('Finding 1: validateFocusArtifactManifest refuses focus-dossier/1.1 without v2.1 document and contractSnapshot', () => {
  const doc = demoDossier();
  const checked = checkFocusArtifact(doc, { contractSnapshot: snapshot, assetInventory: inventory, skipReadability: true });
  assert.equal(checked.ok, true);
  const manifest11 = buildFocusArtifactManifest({
    document: checked.document,
    renderer: { name: 'r', version: '1', entry: 'renderer.html', digest: opaque('r'), files: [], capabilities: [] },
    validator: { name: 'v', version: '1', digest: opaque('v') },
    generator: { name: 'g', version: '1' },
    createdAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(validateFocusArtifactManifest(manifest11).ok, false);
  assert.equal(validateFocusArtifactManifest({ ...manifest11, components: [] }).ok, false);
  const v20Doc = readFocusTemplateJson('evidence');
  assert.equal(validateFocusArtifactManifest(manifest11, { document: v20Doc }).ok, false);
  const v21NoSnap = { ...doc, sections: [] };
  delete v21NoSnap.contractSnapshot;
  assert.equal(validateFocusArtifactManifest(manifest11, { document: v21NoSnap }).ok, false);
  assert.equal(validateFocusArtifactManifest(manifest11, { document: checked.document }).ok, true);
  // Historical v1.1 previousManifest remains accepted by checkFocusArtifact for R3/R4 revision checks
  const rev2 = demoDossier();
  rev2.sections = [rev2.sections[0]];
  const checkRev2 = checkFocusArtifact(rev2, { contractSnapshot: snapshot, assetInventory: inventory, skipReadability: true, previousManifest: manifest11 });
  assert.equal(checkRev2.ok, true);
});

test('Finding 2: checkStandaloneArtifact requires form-action none in CSP and refuses forms and formaction', () => {
  const baseHtml = [
    '<!doctype html><html lang="fr"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">',
    '<title>Offline</title></head><body><main>ok</main></body></html>',
  ].join('');
  assert.equal(checkStandaloneArtifact(baseHtml).ok, true);
  assert.equal(checkStandaloneArtifact(baseHtml.replace("; form-action 'none'", '')).ok, false);
  assert.equal(checkStandaloneArtifact(baseHtml.replace("form-action 'none'", "form-action 'self'")).ok, false);
  assert.equal(checkStandaloneArtifact(baseHtml.replace("form-action 'none'", 'form-action https://example.invalid')).ok, false);
  assert.equal(checkStandaloneArtifact(baseHtml.replace('<main>ok</main>', '<form action="https://example.invalid"><button>Go</button></form>')).ok, false);
  assert.equal(checkStandaloneArtifact(baseHtml.replace('<main>ok</main>', '<form><input name="x"></form>')).ok, false);
  assert.equal(checkStandaloneArtifact(baseHtml.replace('<main>ok</main>', '<button formaction="https://example.invalid">Go</button>')).ok, false);
});

test('Finding 3: validateFocusArtifactManifest cannot bypass 1 MiB UTF-8 cap via serializedBytes override', () => {
  const doc = demoDossier();
  const checked = checkFocusArtifact(doc, { contractSnapshot: snapshot, assetInventory: inventory, skipReadability: true });
  assert.equal(checked.ok, true);
  const manifest = buildFocusArtifactManifest({
    document: checked.document,
    renderer: { name: 'r', version: '1', entry: 'renderer.html', digest: opaque('r'), files: [], capabilities: [] },
    validator: { name: 'v', version: '1', digest: opaque('v') },
    generator: { name: 'g', version: '1' },
    createdAt: '2026-01-01T00:00:00Z',
  });
  const hugeManifest = {
    ...manifest,
    retiredRefs: Array.from({ length: 1200 }, (_, i) => `retired-${i}-${'x'.repeat(900)}`),
  };
  assert.ok(canonicalJsonBytes(hugeManifest).byteLength > 1_048_576);
  const rZero = validateFocusArtifactManifest(hugeManifest, { document: checked.document, serializedBytes: 0 });
  assert.equal(rZero.ok, false);
  assert.ok(rZero.issues.some((i) => i.code === 'MANIFEST_SIZE_EXCEEDED'));
  const rNaN = validateFocusArtifactManifest(hugeManifest, { document: checked.document, serializedBytes: Number.NaN });
  assert.equal(rNaN.ok, false);
  assert.ok(rNaN.issues.some((i) => i.code === 'MANIFEST_SIZE_EXCEEDED'));
});

test('Finding 4: checkStandaloneArtifact verifies effective CSP position in head and scans HTML/SVG/CSS resource refs', () => {
  const cspMeta = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">';
  const baseHtml = `<!doctype html><html lang="fr"><head><meta charset="utf-8">${cspMeta}<title>Offline</title></head><body><main>ok</main></body></html>`;
  // Positive offline HTML/SVG/CSS cases
  const richOffline = baseHtml.replace(
    '<main>ok</main>',
    '<main><a href="#s1">Jump</a><video poster="data:image/png;base64,AA"><track src="data:text/vtt;base64,V0VCVlRU"></video>' +
    '<img src="data:image/png;base64,AA" srcset="data:image/png;base64,AA 1x, data:image/png;base64,BB 2x">' +
    '<svg><defs><g id="i"/></defs><use href="#i"/><image href="data:image/png;base64,AA"/></svg>' +
    '<div style="background-image:url(\'data:image/svg+xml,%3Csvg/%3E\')"></div></main>',
  );
  assert.equal(checkStandaloneArtifact(richOffline).ok, true);

  // CSP placement bypasses
  for (const badCsp of [
    `<!doctype html><html><head><title>Body CSP</title></head><body>${cspMeta}<main>ok</main></body></html>`,
    `<!doctype html><html><head><!-- ${cspMeta} --><title>Comment CSP</title></head><body><main>ok</main></body></html>`,
    `<!doctype html><html><head><noscript>${cspMeta}</noscript><title>Noscript CSP</title></head><body><main>ok</main></body></html>`,
    `<!doctype html><html><head><template>${cspMeta}</template><title>Template CSP</title></head><body><main>ok</main></body></html>`,
    `<!doctype html><html><body><head>${cspMeta}</head><main>ok</main></body></html>`,
  ]) {
    const res = checkStandaloneArtifact(badCsp);
    assert.equal(res.ok, false, `expected refusal for ${badCsp}`);
  }

  // External resource refs in HTML, SVG, and inline/block CSS
  for (const badMarkup of [
    '<video poster="https://example.invalid/image.jpg"></video>',
    '<video><track src="https://example.invalid/sub.vtt"></video>',
    '<img src="data:image/png;base64,AA" srcset="https://example.invalid/2x.png 2x">',
    '<img src="data:image/png;base64,AA" srcset="data:image/png;base64,AA 1x, https://example.invalid/2x.png 2x">',
    '<source srcset="https://example.invalid/pic.webp 1x">',
    '<svg><use href="https://example.invalid/sprite.svg#a"/></svg>',
    '<svg><image xlink:href="https://example.invalid/pic.png"/></svg>',
    '<svg><feImage href="https://example.invalid/fe.png"/></svg>',
    '<div style="background:url(https://example.invalid/bg.png)"></div>',
    '<style>.x{background-image:image-set("https://example.invalid/bg.png" 1x)}</style>',
    '<base href="https://example.invalid/">',
    '<a href="#s1" ping="https://example.invalid/ping">x</a>',
    '<meta http-equiv="refresh" content="0;url=https://example.invalid/">',
  ]) {
    const res = checkStandaloneArtifact(baseHtml.replace('<main>ok</main>', badMarkup));
    assert.equal(res.ok, false, `expected refusal for ${badMarkup}`);
  }
});

test('Finding 5: props volume is cumulative across the document and depth/volume apply to props.state and props.on', () => {
  // 1. Two components each ~180 KiB (< 262 144 alone, ~360 KiB > 262 144 cumulatively)
  const makeRows = () => Array.from({ length: 190 }, () => ['x'.repeat(950)]);
  const twoBig = {
    ...demoDossier(),
    sections: [
      {
        kind: 'component', id: 'dt-a', component: 'DataTable', contractDigest: D.DataTable,
        props: { values: { columns: ['Col'], rows: makeRows() }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } } },
      },
      {
        kind: 'component', id: 'dt-b', component: 'DataTable', contractDigest: D.DataTable,
        props: { values: { columns: ['Col'], rows: makeRows() }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } } },
      },
    ],
  };
  const rCumul = validateDecisionDossierDocument(twoBig, { contractSnapshot: snapshot, assetInventory: inventory });
  assert.equal(rCumul.ok, false);
  assert.ok(rCumul.issues.some((i) => i.code === 'LIMIT_PROPS_VOLUME'));

  // 2. Deep props.state (> maxPropsDepth 8) refused with LIMIT_DATA_DEPTH
  const deepState = { a: { b: { c: { d: { e: { f: { g: { leaf: 'too-deep' } } } } } } } };
  const deepStateDoc = {
    ...demoDossier(),
    sections: [
      {
        kind: 'component', id: 'dt-deep-state', component: 'DataTable', contractDigest: D.DataTable,
        props: { values: { columns: ['Col'], rows: [['a']] }, state: { query: deepState, sortOrder: { column: 'Col', direction: 'asc' } } },
      },
    ],
  };
  const rStateDepth = validateDecisionDossierDocument(deepStateDoc, { contractSnapshot: snapshot });
  assert.equal(rStateDepth.ok, false);
  assert.ok(rStateDepth.issues.some((i) => i.code === 'LIMIT_DATA_DEPTH'));

  // 3. Large props.state (> 262 144 bytes) refused with LIMIT_PROPS_VOLUME
  const hugeStateDoc = {
    ...demoDossier(),
    sections: [
      {
        kind: 'component', id: 'dt-big-state', component: 'DataTable', contractDigest: D.DataTable,
        props: { values: { columns: ['Col'], rows: [['a']] }, state: { query: 'q'.repeat(270_000), sortOrder: { column: 'Col', direction: 'asc' } } },
      },
    ],
  };
  const rStateVol = validateDecisionDossierDocument(hugeStateDoc, { contractSnapshot: snapshot });
  assert.equal(rStateVol.ok, false);
  assert.ok(rStateVol.issues.some((i) => i.code === 'LIMIT_PROPS_VOLUME'));

  // 4. Large props.on (> 262 144 bytes) and deep props.on (> 8) refused
  const hugeOnDoc = {
    ...demoDossier(),
    sections: [
      {
        kind: 'component', id: 'dt-big-on', component: 'DataTable', contractDigest: D.DataTable,
        props: {
          values: { columns: ['Col'], rows: [['a']] },
          state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } },
          on: { filter: { action: 'filter', state: 'query', value: { from: 'literal', value: 'z'.repeat(270_000) } } },
        },
      },
    ],
  };
  const rOnVol = validateDecisionDossierDocument(hugeOnDoc, { contractSnapshot: snapshot });
  assert.equal(rOnVol.ok, false);
  assert.ok(rOnVol.issues.some((i) => i.code === 'LIMIT_PROPS_VOLUME'));

  const deepOnDoc = {
    ...demoDossier(),
    sections: [
      {
        kind: 'component', id: 'dt-deep-on', component: 'DataTable', contractDigest: D.DataTable,
        props: {
          values: { columns: ['Col'], rows: [['a']] },
          state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } },
          on: { filter: { action: 'filter', state: 'query', value: { from: 'literal', value: { a: { b: { c: { d: { e: { f: 'too-deep' } } } } } } } } },
        },
      },
    ],
  };
  const rOnDepth = validateDecisionDossierDocument(deepOnDoc, { contractSnapshot: snapshot });
  assert.equal(rOnDepth.ok, false);
  assert.ok(rOnDepth.issues.some((i) => i.code === 'LIMIT_DATA_DEPTH'));
});
