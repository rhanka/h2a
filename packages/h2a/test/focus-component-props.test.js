import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { canonicalJsonBytes, digestBytes } from '../../focus/dist/artifact/index.js';
import { validateDecisionDossierDocument } from '../../focus/dist/validation/index.js';

const jcsDigest = (v) => digestBytes(canonicalJsonBytes(v));
const opaqueDigest = (tag) => `sha256:${createHash('sha256').update(tag).digest('hex')}`;

const buildSnapshot = (defs) => {
  const contracts = defs.map(def => ({ ...def, contractDigest: jcsDigest(def) }));
  const body = { format: 'ds-contract-snapshot/v1', id: 'sentropic.focus.preact', version: '1.0.0', runtimeDigest: opaqueDigest('runtime:focus-preact'), contracts };
  const snapshotDigest = jcsDigest(body);
  const digests = Object.fromEntries(contracts.map(c => [c.id, c.contractDigest]));
  return { snapshot: { ...body, snapshotDigest }, digests: { snapshot: snapshotDigest, ...digests } };
};

const dsDefs = () => [
  {
    id: 'Card', adapterDigest: opaqueDigest('adapter:Card'), status: 'admissible', reason: 'Declarative content',
    propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 160 }, subtitle: { type: 'string', maxLength: 240 }, interactive: { type: 'boolean' } }, required: ['title'] },
    slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }],
  },
  {
    id: 'DataTable', adapterDigest: opaqueDigest('adapter:DataTable'), status: 'admissible-with-actions', reason: 'Local sort and filter',
    propsSchema: { type: 'object', additionalProperties: false, properties: { columns: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 } }, rows: { type: 'array', maxItems: 1000, items: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } } }, caption: { type: 'string', maxLength: 240 } }, required: ['columns', 'rows'] },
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
    id: 'Tabs', adapterDigest: opaqueDigest('adapter:Tabs'), status: 'admissible-with-actions', reason: 'Local active-tab Signal',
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
    id: 'Tag', adapterDigest: opaqueDigest('adapter:Tag'), status: 'admissible', reason: 'Declarative label',
    propsSchema: { type: 'object', additionalProperties: false, properties: { label: { type: 'string', minLength: 1, maxLength: 80 }, tone: { enum: ['error', 'info', 'neutral', 'success', 'warning'] }, size: { enum: ['md', 'sm'] } }, required: ['label'] },
  },
  {
    id: 'Tile', adapterDigest: opaqueDigest('adapter:Tile'), status: 'admissible', reason: 'Declarative content and local asset',
    propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 160 }, description: { type: 'string', maxLength: 512 }, variant: { enum: ['selectable', 'static'] }, selected: { type: 'boolean' }, image: { type: 'object', additionalProperties: false, properties: { assetId: { type: 'string', maxLength: 128 } }, required: ['assetId'] } }, required: ['title'] },
    assetProps: [{ path: '/props/values/image', mediaTypes: ['image/png', 'image/webp'] }],
  },
];

const { snapshot, digests: D } = buildSnapshot(dsDefs());
const assets = { 'summary-image': { mediaType: 'image/png' } };

const v21 = (sections, snap = snapshot) => ({
  ref: 'dossier:fictitious-h4', subject: 'fictitious-h4', title: 'Fictitious H4', hash: 'h4', cursor: 'c1',
  schemaVersion: 2.1, contractSnapshot: { id: snap.id, version: snap.version, digest: snap.snapshotDigest },
  sections, interactions: [], provenance: { source: 'example:fictitious', readAt: '2026-01-01T00:00:00Z' },
  amendmentTrace: [], sources: [], citations: [], evidenceGroups: [], annexes: [],
});

const demoSections = () => [
  {
    kind: 'component', id: 'card-decision', component: 'Card', contractDigest: D.Card,
    props: { values: { title: 'Decision requested', subtitle: 'Fictitious options' } },
    slots: {
      body: [
        'Fictitious overview.',
        { kind: 'component', id: 'tag-risk', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Moderate', tone: 'warning', size: 'md' } } },
        { kind: 'component', id: 'tag-status', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Ready', tone: 'success', size: 'sm' } } },
      ],
    },
  },
  { kind: 'component', id: 'tile-coverage', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'Coverage', description: 'Five F1 contracts', variant: 'static', image: { assetId: 'summary-image' } } } },
  { kind: 'component', id: 'tile-weight', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'Weight', variant: 'static' } } },
  { kind: 'component', id: 'tile-latency', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'Latency', variant: 'static' } } },
  {
    kind: 'component', id: 'datatable-options', component: 'DataTable', contractDigest: D.DataTable,
    props: {
      values: { columns: ['Option', 'Cost'], rows: [['Standalone', 'Low'], ['Hosted', 'High']] },
      state: { query: '', sortOrder: { column: 'Option', direction: 'asc' } },
      on: { sort: { action: 'sort', state: 'sortOrder', value: { from: 'event' } }, filter: { action: 'filter', state: 'query', value: { from: 'event' } } },
    },
  },
  {
    kind: 'component', id: 'tabs-evidence', component: 'Tabs', contractDigest: D.Tabs,
    props: {
      values: { labels: ['Compliance', 'Performance'] },
      state: { active: 0 },
      on: { 'tab-change': { action: 'set', state: 'active', value: { from: 'event' } } },
    },
    slots: {
      panels: [
        { kind: 'component', id: 'card-compliance', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Compliance' } }, slots: { body: ['Offline checks.'] } },
        { kind: 'component', id: 'card-performance', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Performance' } }, slots: { body: ['Bounded adapters.'] } },
      ],
    },
  },
];

test('F1-H4: accepts dossier.demo.json and refuses DS negative-prop.json and negative-slot.json at exact paths', () => {
  assert.equal(validateDecisionDossierDocument(v21(demoSections()), { contractSnapshot: snapshot, assetInventory: assets }).ok, true);

  const negProp = demoSections();
  negProp[0].slots.body[1].props.values.size = 'xl';
  const rProp = validateDecisionDossierDocument(v21(negProp), { contractSnapshot: snapshot, assetInventory: assets });
  assert.equal(rProp.ok, false);
  assert.ok(rProp.issues.some(i => i.code === 'COMPONENT_PROP_INVALID' && i.path === '$.sections[0].slots.body[1].props.values.size'));

  const negSlot = demoSections();
  negSlot[1].slots = { footnote: ['Outside slot.'] };
  const rSlot = validateDecisionDossierDocument(v21(negSlot), { contractSnapshot: snapshot, assetInventory: assets });
  assert.equal(rSlot.ok, false);
  assert.ok(rSlot.issues.some(i => i.code === 'COMPONENT_SLOT_UNKNOWN' && i.path === '$.sections[1].slots.footnote'));

  let deepCard = { kind: 'component', id: 'card-depth-9', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Depth 9' } }, slots: { body: ['Leaf'] } };
  for (let lvl = 8; lvl >= 1; lvl--) deepCard = { kind: 'component', id: `card-depth-${lvl}`, component: 'Card', contractDigest: D.Card, props: { values: { title: `Depth ${lvl}` } }, slots: { body: [deepCard] } };
  const rDepth = validateDecisionDossierDocument(v21([...demoSections(), deepCard]), { contractSnapshot: snapshot, assetInventory: assets });
  assert.equal(rDepth.ok, false);
  assert.equal(rDepth.issues[0].code, 'LIMIT_SECTION_DEPTH');
});

test('F1-H4: closed meta-schema, declarative actions/values, unsafe refusal, assets, relational checks, and stable order', () => {
  // Open schema, regex, overlapping union rejected at admission.
  for (const badPropsSchema of [
    { type: 'object', additionalProperties: true, properties: {}, required: [] },
    { type: 'object', additionalProperties: false, properties: { s: { type: 'string', maxLength: 8, pattern: 'a+' } }, required: [] },
    { type: 'object', additionalProperties: false, properties: { n: { oneOf: [{ type: 'integer', minimum: 0, maximum: 1 }, { type: 'number', minimum: 2, maximum: 3 }] } }, required: [] },
  ]) {
    const { snapshot: s, digests: d } = buildSnapshot([{ id: 'W', adapterDigest: opaqueDigest('W'), status: 'admissible', reason: 'r', propsSchema: badPropsSchema }]);
    const res = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'w1', component: 'W', contractDigest: d.W, props: { values: {} } }], s), { contractSnapshot: s });
    assert.equal(res.ok, false);
    assert.equal(res.issues[0].code, 'COMPONENT_SCHEMA_INVALID');
  }

  // Unsafe props refused.
  for (const bad of [() => 1, '{{x}}', '<script>x</script>', 'color: red; background: blue', 'https://evil.example/a']) {
    const res = validateDecisionDossierDocument(v21([{ kind: 'component', id: 't', component: 'Tag', contractDigest: D.Tag, props: { values: { label: bad } } }]), { contractSnapshot: snapshot });
    assert.equal(res.ok, false);
    assert.ok(res.issues.some(i => i.code === 'COMPONENT_PROP_UNSAFE' && i.path === '$.sections[0].props.values.label'));
  }

  // Asset inventory check.
  const badAsset = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'ti', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'missing' } } } }]), { contractSnapshot: snapshot, assetInventory: assets });
  assert.equal(badAsset.ok, false);
  assert.ok(badAsset.issues.some(i => i.code === 'COMPONENT_ASSET_UNKNOWN' && i.path === '$.sections[0].props.values.image.assetId'));

  // Relational checks: unique, rowWidth, member, sameLength, index.
  const dup = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'd1', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['A', 'A'], rows: [['1', '2']] }, state: { query: '', sortOrder: { column: 'A', direction: 'asc' } } } }]), { contractSnapshot: snapshot });
  assert.ok(dup.issues?.some(i => i.code === 'CHECK_FAILED' && i.path === '$.sections[0].props.values.columns'));

  const badW = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'd2', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['A', 'B'], rows: [['1']] }, state: { query: '', sortOrder: { column: 'A', direction: 'asc' } } } }]), { contractSnapshot: snapshot });
  assert.ok(badW.issues?.some(i => i.code === 'CHECK_FAILED' && i.path === '$.sections[0].props.values.rows'));

  const badM = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'd3', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['A'], rows: [['1']] }, state: { query: '', sortOrder: { column: 'Z', direction: 'asc' } } } }]), { contractSnapshot: snapshot });
  assert.ok(badM.issues?.some(i => i.code === 'CHECK_FAILED' && i.path === '$.sections[0].props.state.sortOrder.column'));

  const badT = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'tb', component: 'Tabs', contractDigest: D.Tabs, props: { values: { labels: ['A', 'B'] }, state: { active: 1 } }, slots: { panels: [{ kind: 'component', id: 'c1', component: 'Card', contractDigest: D.Card, props: { values: { title: 'C' } } }] } }]), { contractSnapshot: snapshot });
  assert.ok(badT.issues?.some(i => i.code === 'CHECK_FAILED' && i.path === '$.sections[0].props.state.active'));
  assert.ok(badT.issues?.some(i => i.code === 'CHECK_FAILED' && i.path === '$.sections[0].props.values.labels'));

  // Stable diagnostic order under key permutation.
  const a = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'k', component: 'Tag', contractDigest: D.Tag, props: { values: { z: 1, a: 2, size: 'xl' } } }]), { contractSnapshot: snapshot });
  const b = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'k', component: 'Tag', contractDigest: D.Tag, props: { values: { size: 'xl', a: 2, z: 1 } } }]), { contractSnapshot: snapshot });
  assert.deepEqual(a.issues, b.issues);
});
