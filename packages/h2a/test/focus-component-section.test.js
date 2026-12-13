import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFocusArtifact } from '../../focus/dist/artifact/index.js';
import { validateDecisionDossierDocument } from '../../focus/dist/validation/index.js';

const DIGESTS = {
  snapshot: 'sha256:b510f6e5854a310a40d993ab85ea2846994c9599de43e0075e3b82fe452fd539',
  Card: 'sha256:1ec68d7bac67071fe8fb0f8901892dd4a599b968e707bd61bf5d72ef526f129e',
  DataTable: 'sha256:910f1905a51fa534bf9861360dc8f69cba6f5d6293f706d2ef455e8f026c9b69',
  Tabs: 'sha256:c3bf244133746283ff2213f5c5f6620b07021c1c5e0b04c0306fd8a52214fcf1',
  Tag: 'sha256:c462f8ae521f7c43b2b175217e5ca77beeef477112340d325dcea8fed354a5aa',
  Tile: 'sha256:02ad6463bb986345a102d70aa06e12e677273f45e0a61349a7bcdd8e1b9d1d50',
};

const snapshot = {
  id: 'sentropic.focus.preact', version: '1.0.0', snapshotDigest: DIGESTS.snapshot,
  contracts: [
    { id: 'Card', contractDigest: DIGESTS.Card, status: 'admissible', slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }] },
    { id: 'DataTable', contractDigest: DIGESTS.DataTable, status: 'admissible-with-actions' },
    { id: 'Tabs', contractDigest: DIGESTS.Tabs, status: 'admissible-with-actions', slots: [{ name: 'panels', min: 1, max: 8, children: ['Card', 'DataTable', 'Tag', 'Tile'], text: false }] },
    { id: 'Tag', contractDigest: DIGESTS.Tag, status: 'admissible' },
    { id: 'Tile', contractDigest: DIGESTS.Tile, status: 'admissible' },
  ],
};

const card = (id, body) => ({
  kind: 'component', id, component: 'Card', contractDigest: DIGESTS.Card,
  props: { values: { title: id } }, ...(body ? { slots: { body } } : {}),
});

const v21 = (sections) => ({
  ref: 'dossier:orchard-h2', subject: 'orchard', title: 'Orchard', hash: 'h1', cursor: 'c1',
  schemaVersion: 2.1, contractSnapshot: { id: snapshot.id, version: snapshot.version, digest: snapshot.snapshotDigest },
  sections, interactions: [], provenance: { source: 'example:orchard', readAt: '2026-01-01T00:00:00Z' },
  amendmentTrace: [], sources: [], citations: [], evidenceGroups: [], annexes: [],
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

test('refuses depth > 8, nodes > 512, undeclared slot, unknown component, and nested anchor collision', () => {
  let deep = card('d9', [{ kind: 'text', text: 'end' }]);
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

  const valid = checkFocusArtifact(v21([card('a', [{ kind: 'text', text: 'ok' }, card('b')])]), { contractSnapshot: snapshot, skipReadability: true });
  assert.equal(valid.ok, true);
});
