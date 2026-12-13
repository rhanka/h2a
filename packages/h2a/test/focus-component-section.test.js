import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { canonicalJsonBytes, checkFocusArtifact, digestBytes } from '../../focus/dist/artifact/index.js';
import { validateDecisionDossierDocument, validateDecisionDossierSemantics } from '../../focus/dist/validation/index.js';
import { evidenceFixture } from '../focus-kit/test/evidence-fixtures.mjs';

const require = createRequire(import.meta.url);
const jcsDigest = (v) => digestBytes(canonicalJsonBytes(v));
const opaqueDigest = (tag) => `sha256:${createHash('sha256').update(tag).digest('hex')}`;

const buildSnapshot = () => {
  const defs = [
    { id: 'Card', adapterDigest: opaqueDigest('adapter:Card'), status: 'admissible', reason: 'Declarative', propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', maxLength: 160 } }, required: ['title'] }, slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }] },
    { id: 'DataTable', adapterDigest: opaqueDigest('adapter:DataTable'), status: 'admissible-with-actions', reason: 'Actions', propsSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] } },
    { id: 'Tabs', adapterDigest: opaqueDigest('adapter:Tabs'), status: 'admissible-with-actions', reason: 'Tabs', propsSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] }, slots: [{ name: 'panels', min: 1, max: 8, children: ['Card', 'DataTable', 'Tag', 'Tile'], text: false }] },
    { id: 'Tag', adapterDigest: opaqueDigest('adapter:Tag'), status: 'admissible', reason: 'Tag', propsSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] } },
    { id: 'Tile', adapterDigest: opaqueDigest('adapter:Tile'), status: 'admissible', reason: 'Tile', propsSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] } },
  ];
  const contracts = defs.map(d => ({ ...d, contractDigest: jcsDigest(d) }));
  const body = { format: 'ds-contract-snapshot/v1', id: 'sentropic.focus.preact', version: '1.0.0', runtimeDigest: opaqueDigest('runtime:focus-preact'), contracts };
  const snapshotDigest = jcsDigest(body);
  const digests = Object.fromEntries(contracts.map(c => [c.id, c.contractDigest]));
  return { snapshot: { ...body, snapshotDigest }, digests: { snapshot: snapshotDigest, ...digests } };
};

const { snapshot, digests: DIGESTS } = buildSnapshot();

const card = (id, body) => ({
  kind: 'component', id, component: 'Card', contractDigest: DIGESTS.Card,
  props: { values: { title: id } }, ...(body !== undefined ? { slots: { body } } : {}),
});

const v21 = (sections, extra = {}) => ({
  ref: 'dossier:orchard-h2', subject: 'orchard', title: 'Orchard', hash: 'h1', cursor: 'c1',
  schemaVersion: 2.1, contractSnapshot: { id: snapshot.id, version: snapshot.version, digest: snapshot.snapshotDigest },
  sections, interactions: [], provenance: { source: 'example:orchard', readAt: '2026-01-01T00:00:00Z' },
  amendmentTrace: [], sources: [], citations: [], evidenceGroups: [], annexes: [],
  ...extra,
});

test('refuses negative-digest DataTable carrying Tabs digest at exact path', () => {
  const doc = v21([
    card('c0'), card('c1'), card('c2'), card('c3'),
    { kind: 'component', id: 'dt', component: 'DataTable', contractDigest: DIGESTS.Tabs, props: { values: { columns: ['A'], rows: [['1']] } } },
  ]);
  const res = validateDecisionDossierDocument(doc, { contractSnapshot: snapshot });
  assert.equal(res.ok, false);
  assert.ok(res.issues.some(i => i.code === 'COMPONENT_CONTRACT_MISMATCH' && i.path === '$.sections[4].contractDigest'));
});

test('enforces plain string slot children, snapshot binding, slot cardinality, schema parity, and historical diagnostics', () => {
  // Depth > 8, nodes > 512, undeclared slot, unknown component, nested anchor collision.
  let deep = card('d9', ['end']);
  for (let i = 8; i >= 1; i--) deep = card(`d${i}`, [deep]);
  assert.equal(validateDecisionDossierDocument(v21([deep]), { contractSnapshot: snapshot }).issues?.[0]?.code, 'LIMIT_SECTION_DEPTH');

  const many = Array.from({ length: 513 }, (_, i) => ({ kind: 'component', id: `t-${i}`, component: 'Tile', contractDigest: DIGESTS.Tile, props: { values: { title: 't' } } }));
  assert.equal(validateDecisionDossierDocument(v21(many), { contractSnapshot: snapshot }).issues?.[0]?.code, 'LIMIT_NODES');

  const badSlot = validateDecisionDossierDocument(v21([{ kind: 'component', id: 't', component: 'Tile', contractDigest: DIGESTS.Tile, props: { values: {} }, slots: { footnote: [] } }]), { contractSnapshot: snapshot });
  assert.ok(badSlot.issues?.some(i => i.code === 'COMPONENT_SLOT_UNKNOWN' && i.path === '$.sections[0].slots.footnote'));

  const unknown = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'u', component: 'Unknown', contractDigest: DIGESTS.Card, props: { values: {} } }]), { contractSnapshot: snapshot });
  assert.ok(unknown.issues?.some(i => i.code === 'COMPONENT_UNKNOWN'));

  const collision = validateDecisionDossierDocument(v21([card('a', [card('dup')]), card('b', [card('dup')])]), { contractSnapshot: snapshot });
  assert.ok(collision.issues?.some(i => i.code === 'duplicate_id' && i.path === '$.sections[1].slots.body[0].id'));

  // (B) Plain string accepted; {kind:'text'} object refused in validator and JSON schema.
  const valid = checkFocusArtifact(v21([card('a', ['ok', card('b')])]), { contractSnapshot: snapshot, skipReadability: true });
  assert.equal(valid.ok, true);
  const legacyText = validateDecisionDossierDocument(v21([card('a', [{ kind: 'text', text: 'old' }])]), { contractSnapshot: snapshot });
  assert.equal(legacyText.ok, false);
  assert.ok(legacyText.issues.some(i => i.code === 'SECTION_KIND_INVALID' && i.path === '$.sections[0].slots.body[0].kind'));

  // (P1-1) Document contractSnapshot required when components exist, even if options.contractSnapshot is supplied.
  const { contractSnapshot: _drop, ...noDocSnap } = v21([card('a')]);
  const missingSnapRes = validateDecisionDossierDocument(noDocSnap, { contractSnapshot: snapshot });
  assert.equal(missingSnapRes.ok, false);
  assert.ok(missingSnapRes.issues.some(i => i.code === 'SNAPSHOT_REF_MISMATCH' && i.path === '$.contractSnapshot'));

  // (P1-2) Slot cardinality: Tabs without panels and Card with 17 children refused.
  const tabsNoPanels = validateDecisionDossierDocument(v21([{ kind: 'component', id: 'tabs-empty', component: 'Tabs', contractDigest: DIGESTS.Tabs, props: { values: {} } }]), { contractSnapshot: snapshot });
  assert.equal(tabsNoPanels.ok, false);
  assert.ok(tabsNoPanels.issues.some(i => i.code === 'COMPONENT_SLOT_CARDINALITY' && i.path === '$.sections[0].slots.panels'));
  const card17 = validateDecisionDossierDocument(v21([card('c17', Array.from({ length: 17 }, (_, i) => `s${i}`))]), { contractSnapshot: snapshot });
  assert.equal(card17.ok, false);
  assert.ok(card17.issues.some(i => i.code === 'COMPONENT_SLOT_CARDINALITY' && i.path === '$.sections[0].slots.body'));

  // (P2-3) Schema/validator parity on contractSnapshot.id and conditional contractSnapshot requirement.
  const Ajv2020 = require('ajv/dist/2020.js');
  const v20 = require('../../focus/schemas/decision-dossier-document.v2.0.schema.json');
  const v2 = require('../../focus/schemas/decision-dossier-document.v2.schema.json');
  const v21Schema = require('../../focus/schemas/decision-dossier-document.v2.1.schema.json');
  const ajvValidate = new Ajv2020({ strict: false }).addSchema([v20, v2]).compile(v21Schema);
  assert.equal(ajvValidate(noDocSnap), false);
  assert.equal(ajvValidate(v21([card('a', [{ kind: 'text', text: 'old' }])])), false);
  assert.equal(ajvValidate(v21([card('a', ['plain'])])), true);
  for (const badId of ['Sentropic.focus', '1bad', 'bad_id', 'a..b']) {
    const doc = v21([], { contractSnapshot: { id: badId, version: '1.0.0', digest: DIGESTS.snapshot } });
    assert.equal(ajvValidate(doc), false);
    assert.equal(validateDecisionDossierDocument(doc).ok, false);
  }

  // (P2-4) Historical v2.0 paths & priority + v1/v2.0 semantic exhaustiveness preserved.
  const v2Dup = evidenceFixture();
  v2Dup.sections[1].id = v2Dup.sections[0].id;
  const v2DupRes = validateDecisionDossierDocument(v2Dup);
  assert.equal(v2DupRes.ok, false);
  assert.equal(v2DupRes.issues[0].path, '$.sections');

  const v2Prio = evidenceFixture();
  v2Prio.sources[0].sha256 = '0'.repeat(64);
  v2Prio.annexes[0].id = v2Prio.sections[0].id;
  assert.equal(validateDecisionDossierDocument(v2Prio).issues?.[0]?.code, 'source_digest');

  const v2Sem = evidenceFixture();
  v2Sem.sections[1].id = v2Sem.sections[0].id;
  v2Sem.interactions = [{ name: 'amend', targetRef: 'ghost:missing', label: 'Amend', enabled: false }];
  const semCodes = validateDecisionDossierSemantics(v2Sem).map(i => i.code);
  assert.ok(semCodes.includes('duplicate_id') && semCodes.includes('unresolved_target'));
});
