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
