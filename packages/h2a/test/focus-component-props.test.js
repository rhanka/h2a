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

const v21 = (sections, snap = snapshot, extra = {}) => ({
  ref: 'dossier:fictitious-h4', subject: 'fictitious-h4', title: 'Fictitious H4', hash: 'h4', cursor: 'c1',
  schemaVersion: 2.1, contractSnapshot: { id: snap.id, version: snap.version, digest: snap.snapshotDigest },
  sections, interactions: [], provenance: { source: 'example:fictitious', readAt: '2026-01-01T00:00:00Z' },
  amendmentTrace: [], sources: [], citations: [], evidenceGroups: [], annexes: [],
  ...extra,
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

test('F1-H4: accepts dossier.demo.json and refuses DS negative-prop.json, negative-slot.json, and negative-depth.json at exact paths', () => {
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

test('F1-H4: closed meta-schema, state/on, positive safety, verified asset inventory, proto keys, relational checks, and escaped paths', () => {
  for (const badPropsSchema of [
    { type: 'object', additionalProperties: true, properties: {}, required: [] },
    { type: 'object', additionalProperties: false, properties: { s: { type: 'string', maxLength: 8, pattern: 'a+' } }, required: [] },
    { type: 'object', additionalProperties: false, properties: { n: { oneOf: [{ type: 'integer', minimum: 0, maximum: 1 }, { type: 'number', minimum: 2, maximum: 3 }] } }, required: [] },
    JSON.parse('{"type":"object","additionalProperties":false,"properties":{"__proto__":{"type":"string","maxLength":8}},"required":[]}'),
    { type: 'object', additionalProperties: false, properties: { constructor: { type: 'string', maxLength: 8 } }, required: [] },
    { type: 'object', additionalProperties: false, properties: { onClick: { type: 'string', maxLength: 8 } }, required: [] },
  ]) {
    const { snapshot: s, digests: d } = buildSnapshot([{ id: 'W', adapterDigest: opaqueDigest('W'), status: 'admissible', reason: 'r', propsSchema: badPropsSchema }]);
    const res = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'w1', component: 'W', contractDigest: d.W, props: { values: {} } }], s), { contractSnapshot: s });
    assert.equal(res.ok, false);
    assert.equal(res.issues[0].code, 'COMPONENT_SCHEMA_INVALID');
  }

  // Blocker 1: state and on validated against declared signals/events.
  const noSig = validateDecisionDossierDocument(v21([{ kind: 'component', id: 't1', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Ok' }, state: { x: 1 }, on: { ev: { action: 'toggle', state: 'x' } } } }]), { contractSnapshot: snapshot });
  assert.equal(noSig.ok, false);
  assert.ok(noSig.issues.some(i => i.code === 'STATE_UNKNOWN' && i.path === '$.sections[0].props.state'));
  assert.ok(noSig.issues.some(i => i.code === 'EVENT_UNKNOWN' && i.path === '$.sections[0].props.on.ev'));

  const badAct = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'dt1', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['A'], rows: [['1']] }, state: { query: '', sortOrder: { column: 'A', direction: 'asc' } }, on: { sort: { action: 'exportComments', format: 'json' } } } }]), { contractSnapshot: snapshot });
  assert.equal(badAct.ok, false);
  assert.ok(badAct.issues.some(i => i.code === 'ACTION_NOT_PERMITTED' && i.path === '$.sections[0].props.on.sort'));

  // Blocker 2: code props & remote URIs refused; literal text inert.
  const fnRes = validateDecisionDossierDocument(v21([{ kind: 'component', id: 't-fn', component: 'Tag', contractDigest: D.Tag, props: { values: { label: () => 1 } } }]), { contractSnapshot: snapshot });
  assert.equal(fnRes.ok, false);
  assert.ok(fnRes.issues.some(i => i.code === 'COMPONENT_CODE_PROP_FORBIDDEN' && i.path === '$.sections[0].props.values.label'));

  for (const remote of ['https://evil.example/a', 'file:///etc/passwd', 'data:text/javascript,1', 'java\tscript:alert(1)', '//evil.example/x']) {
    const res = validateDecisionDossierDocument(v21([{ kind: 'component', id: 't-u', component: 'Tag', contractDigest: D.Tag, props: { values: { label: remote } } }]), { contractSnapshot: snapshot });
    assert.equal(res.ok, false);
    assert.ok(res.issues.some(i => i.code === 'COMPONENT_REMOTE_RESOURCE_FORBIDDEN' && i.path === '$.sections[0].props.values.label'));
  }
  assert.equal(validateDecisionDossierDocument(v21([{ kind: 'component', id: 't-lit', component: 'Tag', contractDigest: D.Tag, props: { values: { label: '<b>inert</b>' } } }]), { contractSnapshot: snapshot }).ok, true);

  // Blocker 3: no fallback to doc.sources; Major 6: assetId must be required.
  const srcFallback = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'ti-src', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'summary-image' } } } }], snapshot, {
    sources: [{ id: 'summary-image', title: 'S', kind: 'file', locator: 'a.png', sha256: 'a'.repeat(64), mediaType: 'image/png' }],
  }), { contractSnapshot: snapshot });
  assert.equal(srcFallback.ok, false);
  assert.ok(srcFallback.issues.some(i => i.code === 'COMPONENT_ASSET_UNKNOWN' && i.path === '$.sections[0].props.values.image.assetId'));

  const badMime = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'ti', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'bad-svg' } } } }]), { contractSnapshot: snapshot, assetInventory: { 'bad-svg': { mediaType: 'image/svg+xml' } } });
  assert.equal(badMime.ok, false);
  assert.ok(badMime.issues.some(i => i.code === 'COMPONENT_ASSET_MEDIA_TYPE' && i.path === '$.sections[0].props.values.image.assetId'));

  const { snapshot: optASnap, digests: oaD } = buildSnapshot([{ id: 'BT', adapterDigest: opaqueDigest('BT'), status: 'admissible', reason: 'r', propsSchema: { type: 'object', additionalProperties: false, properties: { img: { type: 'object', additionalProperties: false, properties: { assetId: { type: 'string', maxLength: 32 } }, required: [] } }, required: [] }, assetProps: [{ path: '/props/values/img', mediaTypes: ['image/png'] }] }]);
  const optARes = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'bt', component: 'BT', contractDigest: oaD.BT, props: { values: {} } }], optASnap), { contractSnapshot: optASnap });
  assert.equal(optARes.ok, false);
  assert.equal(optARes.issues[0].code, 'COMPONENT_SCHEMA_INVALID');

  // Blocker 4: prototype keys in data.
  const protoData = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'p', component: 'Tag', contractDigest: D.Tag, props: { values: JSON.parse('{"label":"Ok","__proto__":{"a":1}}') } }]), { contractSnapshot: snapshot });
  assert.equal(protoData.ok, false);
  assert.ok(protoData.issues.some(i => i.path === '$.sections[0].props.values.__proto__'));

  // Major 5: relational checks executed from snapshot.
  const badCheck = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'dt-c', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['A', 'B'], rows: [['only-one']] }, state: { query: '', sortOrder: { column: 'A', direction: 'asc' } } } }]), { contractSnapshot: snapshot });
  assert.equal(badCheck.ok, false);
  assert.ok(badCheck.issues.some(i => i.code === 'CHECK_FAILED'));

  const badIdx = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'tb-c', component: 'Tabs', contractDigest: D.Tabs, props: { values: { labels: ['A'] }, state: { active: 1 } }, slots: { panels: [{ kind: 'component', id: 'c1', component: 'Card', contractDigest: D.Card, props: { values: { title: 'C' } } }] } }]), { contractSnapshot: snapshot });
  assert.equal(badIdx.ok, false);
  assert.ok(badIdx.issues.some(i => i.code === 'CHECK_FAILED'));

  // Major 7: escaped bracket notation for non-simple keys & stable order.
  const dotted = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'k-dot', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Ok', 'a.b': 1 } } }]), { contractSnapshot: snapshot });
  assert.equal(dotted.ok, false);
  assert.ok(dotted.issues.some(i => i.path === '$.sections[0].props.values["a.b"]'));

  const a = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'k', component: 'Tag', contractDigest: D.Tag, props: { values: { z: 1, a: 2, size: 'xl' } } }]), { contractSnapshot: snapshot });
  const b = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'k', component: 'Tag', contractDigest: D.Tag, props: { values: { size: 'xl', a: 2, z: 1 } } }]), { contractSnapshot: snapshot });
  assert.deepEqual(a.issues, b.issues);
});
