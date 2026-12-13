import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  buildFocusArtifactManifest,
  checkFocusArtifact,
  extractDocumentAnchors,
  extractDocumentAnchorsWithPaths,
} from '../src/artifact/index.js';
import { canonicalizeSnapshotJson, verifyContractSnapshot } from '../src/contract-snapshot/index.js';
import {
  COMPONENT_MAX_DEPTH,
  COMPONENT_MAX_NODES,
  validateDecisionDossierDocument,
  validateDecisionDossierStructure,
  type ApprovedContractSnapshot,
} from '../src/validation/index.js';

const require = createRequire(import.meta.url);
const DIGESTS = {
  snapshot: 'sha256:b510f6e5854a310a40d993ab85ea2846994c9599de43e0075e3b82fe452fd539',
  Card: 'sha256:1ec68d7bac67071fe8fb0f8901892dd4a599b968e707bd61bf5d72ef526f129e',
  DataTable: 'sha256:910f1905a51fa534bf9861360dc8f69cba6f5d6293f706d2ef455e8f026c9b69',
  Tabs: 'sha256:c3bf244133746283ff2213f5c5f6620b07021c1c5e0b04c0306fd8a52214fcf1',
  Tag: 'sha256:c462f8ae521f7c43b2b175217e5ca77beeef477112340d325dcea8fed354a5aa',
  Tile: 'sha256:02ad6463bb986345a102d70aa06e12e677273f45e0a61349a7bcdd8e1b9d1d50',
} as const;

const dsSnapshot: ApprovedContractSnapshot = {
  id: 'sentropic.focus.preact',
  version: '1.0.0',
  snapshotDigest: DIGESTS.snapshot,
  contracts: [
    {
      id: 'Card', contractDigest: DIGESTS.Card, status: 'admissible',
      slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }],
    },
    { id: 'DataTable', contractDigest: DIGESTS.DataTable, status: 'admissible-with-actions' },
    {
      id: 'Tabs', contractDigest: DIGESTS.Tabs, status: 'admissible-with-actions',
      slots: [{ name: 'panels', min: 1, max: 8, children: ['Card', 'DataTable', 'Tag', 'Tile'], text: false }],
    },
    { id: 'Tag', contractDigest: DIGESTS.Tag, status: 'admissible' },
    { id: 'Tile', contractDigest: DIGESTS.Tile, status: 'admissible' },
  ],
};

const cardNode = (id: string, body?: unknown[]) => ({
  kind: 'component', id, component: 'Card', contractDigest: DIGESTS.Card,
  props: { values: { title: `Card ${id}` } },
  ...(body !== undefined ? { slots: { body } } : {}),
});

const nestedCards = (depth: number, leafText = true): Record<string, unknown> => {
  let current: Record<string, unknown> = cardNode(
    `card-depth-${depth}`,
    leafText ? [{ kind: 'text', text: 'Leaf content.' }] : undefined,
  );
  for (let level = depth - 1; level >= 1; level--) {
    current = cardNode(`card-depth-${level}`, [current]);
  }
  return current;
};

const demoSections = (): Record<string, unknown>[] => [
  {
    kind: 'component', id: 'card-decision', component: 'Card', contractDigest: DIGESTS.Card,
    props: { values: { title: 'Decision summary', subtitle: 'Fictitious demo' } },
    slots: {
      body: [
        { kind: 'text', text: 'Fictitious overview paragraph.' },
        { kind: 'component', id: 'tag-risk', component: 'Tag', contractDigest: DIGESTS.Tag, props: { values: { label: 'Moderate', tone: 'warning', size: 'md' } } },
        { kind: 'component', id: 'tag-status', component: 'Tag', contractDigest: DIGESTS.Tag, props: { values: { label: 'Ready', tone: 'success', size: 'sm' } } },
      ],
    },
  },
  { kind: 'component', id: 'tile-coverage', component: 'Tile', contractDigest: DIGESTS.Tile, props: { values: { title: 'Coverage', variant: 'static' } } },
  { kind: 'component', id: 'tile-weight', component: 'Tile', contractDigest: DIGESTS.Tile, props: { values: { title: 'Weight', variant: 'static' } } },
  { kind: 'component', id: 'tile-latency', component: 'Tile', contractDigest: DIGESTS.Tile, props: { values: { title: 'Latency', variant: 'static' } } },
  {
    kind: 'component', id: 'datatable-options', component: 'DataTable', contractDigest: DIGESTS.DataTable,
    caption: 'Options comparison',
    props: {
      values: { columns: ['Option', 'Cost'], rows: [['Alpha', 'Low'], ['Beta', 'High']] },
      state: { query: '', sortOrder: { column: 'Option', direction: 'asc' } },
      on: { sort: { action: 'sort', state: 'sortOrder', value: { from: 'event' } } },
    },
  },
  {
    kind: 'component', id: 'tabs-evidence', component: 'Tabs', contractDigest: DIGESTS.Tabs,
    accessibleName: 'Evidence panels',
    props: {
      values: { labels: ['Compliance', 'Performance'] },
      state: { active: 0 },
      on: { 'tab-change': { action: 'set', state: 'active', value: { from: 'event' } } },
    },
    slots: {
      panels: [
        cardNode('card-compliance', [{ kind: 'text', text: 'Offline checks.' }]),
        cardNode('card-performance', [{ kind: 'text', text: 'Reproducible timings.' }]),
      ],
    },
  },
];

const dossierV21 = (sections: unknown[], extra: Record<string, unknown> = {}) => ({
  ref: 'dossier:orchard-components',
  subject: 'orchard-components',
  title: 'Orchard component dossier',
  hash: 'snapshot-v21',
  cursor: 'c1',
  schemaVersion: 2.1,
  contractSnapshot: { id: dsSnapshot.id, version: dsSnapshot.version, digest: dsSnapshot.snapshotDigest },
  sections,
  interactions: [],
  provenance: { source: 'example:orchard', readAt: '2026-01-01T00:00:00Z' },
  amendmentTrace: [],
  sources: [],
  citations: [],
  evidenceGroups: [],
  annexes: [],
  ...extra,
});

describe('F1-H2: closed recursive component section and SlotNode', () => {
  it('accepts a valid nested v2.1 dossier and matches the published v2.1 JSON schema', () => {
    const doc = dossierV21(demoSections());
    const result = validateDecisionDossierDocument(doc, { contractSnapshot: dsSnapshot });
    expect(result).toEqual({ ok: true, value: doc });

    const Ajv2020 = require('ajv/dist/2020.js');
    const v20 = require('../schemas/decision-dossier-document.v2.0.schema.json');
    const v2 = require('../schemas/decision-dossier-document.v2.schema.json');
    const v21 = require('../schemas/decision-dossier-document.v2.1.schema.json');
    const validate = new Ajv2020({ strict: false }).addSchema([v20, v2]).compile(v21);
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...doc, sections: [{ ...cardNode('c1'), extraField: true }] })).toBe(false);
    expect(validate({ ...doc, sections: [cardNode('c1', [{ kind: 'text', text: 'hi', extra: 1 }])] })).toBe(false);
  });

  it('refuses DS negative-digest.json pattern (DataTable carrying Tabs digest) with COMPONENT_CONTRACT_MISMATCH at exact path', () => {
    const sections = demoSections();
    sections[4] = { ...sections[4], contractDigest: DIGESTS.Tabs };
    const result = validateDecisionDossierDocument(dossierV21(sections), { contractSnapshot: dsSnapshot });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_CONTRACT_MISMATCH',
        path: '$.sections[4].contractDigest',
      }));
    }

    const nestedBad = demoSections();
    (nestedBad[0]!.slots as { body: Record<string, unknown>[] }).body[1]!.contractDigest = DIGESTS.Card;
    const nestedRes = validateDecisionDossierDocument(dossierV21(nestedBad), { contractSnapshot: dsSnapshot });
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) {
      expect(nestedRes.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_CONTRACT_MISMATCH',
        path: '$.sections[0].slots.body[1].contractDigest',
      }));
    }
  });

  it('enforces depth 8 and 512 node bounds iteratively BEFORE recursion', () => {
    expect(COMPONENT_MAX_DEPTH).toBe(8);
    expect(COMPONENT_MAX_NODES).toBe(512);

    expect(validateDecisionDossierDocument(dossierV21([nestedCards(8)]), { contractSnapshot: dsSnapshot }).ok).toBe(true);

    const tooDeep = validateDecisionDossierDocument(dossierV21([nestedCards(9)]), { contractSnapshot: dsSnapshot });
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) {
      expect(tooDeep.issues[0]).toMatchObject({
        code: 'LIMIT_SECTION_DEPTH',
        path: '$.sections[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0]',
      });
    }

    // Extreme nesting must fail iteratively without exhausting JS stack.
    const extreme = validateDecisionDossierStructure(dossierV21([nestedCards(250, false)]), { contractSnapshot: dsSnapshot });
    expect(extreme.ok).toBe(false);
    if (!extreme.ok) expect(extreme.issues[0]?.code).toBe('LIMIT_SECTION_DEPTH');

    const exact512 = Array.from({ length: 512 }, (_, i) => ({
      kind: 'component', id: `tile-${i}`, component: 'Tile', contractDigest: DIGESTS.Tile, props: { values: { title: `T${i}` } },
    }));
    expect(validateDecisionDossierDocument(dossierV21(exact512), { contractSnapshot: dsSnapshot }).ok).toBe(true);

    const over512 = validateDecisionDossierDocument(dossierV21([...exact512, {
      kind: 'component', id: 'tile-512', component: 'Tile', contractDigest: DIGESTS.Tile, props: { values: { title: 'Overflow' } },
    }]), { contractSnapshot: dsSnapshot });
    expect(over512.ok).toBe(false);
    if (!over512.ok) expect(over512.issues[0]).toMatchObject({ code: 'LIMIT_NODES', path: '$.sections[512]' });
  });

  it('refuses undeclared slots, forbidden slot text, disallowed slot children, and slot cardinality', () => {
    const sections = demoSections();
    sections[1] = { ...sections[1], slots: { footnote: [{ kind: 'text', text: 'Outside slot.' }] } };
    const undeclared = validateDecisionDossierDocument(dossierV21(sections), { contractSnapshot: dsSnapshot });
    expect(undeclared.ok).toBe(false);
    if (!undeclared.ok) {
      expect(undeclared.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_SLOT_UNKNOWN',
        path: '$.sections[1].slots.footnote',
      }));
    }

    const tabsWithText = dossierV21([{
      kind: 'component', id: 'tabs-bad', component: 'Tabs', contractDigest: DIGESTS.Tabs,
      props: { values: { labels: ['A'] } },
      slots: { panels: [{ kind: 'text', text: 'Forbidden text' }] },
    }]);
    const textRes = validateDecisionDossierDocument(tabsWithText, { contractSnapshot: dsSnapshot });
    expect(textRes.ok).toBe(false);
    if (!textRes.ok) expect(textRes.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_SLOT_TEXT_FORBIDDEN', path: '$.sections[0].slots.panels[0]' }));

    const tabsInTabs = dossierV21([{
      kind: 'component', id: 'tabs-outer', component: 'Tabs', contractDigest: DIGESTS.Tabs,
      props: { values: { labels: ['A'] } },
      slots: {
        panels: [{
          kind: 'component', id: 'tabs-inner', component: 'Tabs', contractDigest: DIGESTS.Tabs,
          props: { values: { labels: ['B'] } },
          slots: { panels: [cardNode('inner-card')] },
        }],
      },
    }]);
    const childRes = validateDecisionDossierDocument(tabsInTabs, { contractSnapshot: dsSnapshot });
    expect(childRes.ok).toBe(false);
    if (!childRes.ok) expect(childRes.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_SLOT_CHILD_UNKNOWN', path: '$.sections[0].slots.panels[0].component' }));
  });

  it('refuses unknown components, missing snapshot, needs-work, and invalid resource IDs; accepts injective ui:// IDs', () => {
    const unknown = validateDecisionDossierDocument(dossierV21([{
      kind: 'component', id: 'mystery', component: 'MysteryBox', contractDigest: DIGESTS.Card, props: { values: {} },
    }]), { contractSnapshot: dsSnapshot });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_UNKNOWN', path: '$.sections[0].component' }));

    const noSnap = validateDecisionDossierDocument(dossierV21([cardNode('c1')]));
    expect(noSnap.ok).toBe(false);
    if (!noSnap.ok) expect(noSnap.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_UNKNOWN', path: '$.sections[0].component' }));

    const resourceValid = validateDecisionDossierDocument(dossierV21([{
      ...cardNode('c-uri'), component: 'ui://sentropic/components/Card',
    }]), { contractSnapshot: dsSnapshot });
    expect(resourceValid.ok).toBe(true);

    for (const badRef of ['Card/2', 'ui://sentropic/components/%43ard', 'ui://sentropic/components/../Card']) {
      const bad = validateDecisionDossierDocument(dossierV21([{ ...cardNode('c-bad'), component: badRef }]), { contractSnapshot: dsSnapshot });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_RESOURCE_ID_INVALID', path: '$.sections[0].component' }));
    }

    const needsWorkSnap: ApprovedContractSnapshot = {
      ...dsSnapshot,
      contracts: [{ id: 'DraftWidget', contractDigest: DIGESTS.Card, status: 'needs-work' }],
    };
    const ineligible = validateDecisionDossierDocument(dossierV21([{
      kind: 'component', id: 'draft', component: 'DraftWidget', contractDigest: DIGESTS.Card, props: { values: {} },
    }]), { contractSnapshot: needsWorkSnap });
    expect(ineligible.ok).toBe(false);
    if (!ineligible.ok) expect(ineligible.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_INELIGIBLE', path: '$.sections[0].component' }));
  });

  it('enforces global anchor index and R1-R6 across nested slots before reference resolution', () => {
    // Nested slot collision refused BEFORE unresolved annex backRef / interaction targetRef.
    const colliding = dossierV21([
      cardNode('outer-a', [cardNode('shared-id')]),
      cardNode('outer-b', [cardNode('shared-id')]),
    ], {
      interactions: [{ name: 'amend', targetRef: 'ghost:missing', label: 'Amend', enabled: false }],
      annexes: [{ id: 'annex-1', title: 'A', summary: 'S', blocks: [{ kind: 'text', text: 'T' }], backRefs: ['ghost:missing'] }],
    });
    const colRes = validateDecisionDossierDocument(colliding, { contractSnapshot: dsSnapshot });
    expect(colRes.ok).toBe(false);
    if (!colRes.ok) {
      expect(colRes.issues).toEqual([expect.objectContaining({ code: 'duplicate_id', path: '$.sections[1].slots.body[0].id' })]);
    }

    // Nested component colliding with historical annex ID refused before reference resolution.
    const crossFamily = dossierV21([
      cardNode('outer-c', [cardNode('annex-dup')]),
    ], {
      annexes: [{ id: 'annex-dup', title: 'A', summary: 'S', blocks: [{ kind: 'text', text: 'T' }], backRefs: ['ghost:missing'] }],
    });
    const crossRes = validateDecisionDossierDocument(crossFamily, { contractSnapshot: dsSnapshot });
    expect(crossRes.ok).toBe(false);
    if (!crossRes.ok) {
      expect(crossRes.issues).toEqual([expect.objectContaining({ code: 'duplicate_id', path: '$.annexes[0].id' })]);
    }

    // Business ID inside props.values is NEVER treated as a Focus anchor.
    const propIdDoc = dossierV21([
      { kind: 'component', id: 'card-a', component: 'Card', contractDigest: DIGESTS.Card, props: { values: { title: 'A', id: 'card-b' } } },
      cardNode('card-b'),
    ]);
    expect(validateDecisionDossierDocument(propIdDoc, { contractSnapshot: dsSnapshot }).ok).toBe(true);

    // R1, R3, R4, R6 across nested slots via checkFocusArtifact.
    const rev1 = dossierV21([cardNode('root-1', [cardNode('moved-card'), { kind: 'component', id: 'retired-tag', component: 'Tag', contractDigest: DIGESTS.Tag, props: { values: { label: 'Old' } } }]), cardNode('root-2')]);
    const check1 = checkFocusArtifact(rev1, { contractSnapshot: dsSnapshot, skipReadability: true });
    expect(check1.ok).toBe(true);
    if (!check1.ok) return;
    expect(extractDocumentAnchorsWithPaths(check1.document)).toContainEqual({
      id: 'moved-card', family: 'section', kind: 'component:Card', path: '$.sections[0].slots.body[0].id',
    });
    expect(extractDocumentAnchors(check1.document).map(a => a.id)).toEqual(['moved-card', 'retired-tag', 'root-1', 'root-2']);

    const manifest1 = buildFocusArtifactManifest({
      document: check1.document,
      renderer: { name: 'r', version: '1', entry: 'index.html', digest: DIGESTS.Card, files: [], capabilities: [] },
      validator: { name: 'v', version: '1', digest: DIGESTS.Card },
      generator: { name: 'g', version: '1' },
      createdAt: '2026-01-01T00:00:00Z',
    });

    // Moving moved-card to root-2 slot preserves identity (R3 passes) and retires retired-tag.
    const rev2 = dossierV21([cardNode('root-1'), cardNode('root-2', [cardNode('moved-card')])]);
    const check2 = checkFocusArtifact(rev2, { contractSnapshot: dsSnapshot, skipReadability: true, previousManifest: manifest1 });
    expect(check2.ok).toBe(true);
    if (!check2.ok) return;
    expect(check2.retiredRefs).toEqual(['retired-tag']);

    // R3: changing moved-card from Card to Tag refuses.
    const revKindChanged = dossierV21([cardNode('root-1'), cardNode('root-2', [{
      kind: 'component', id: 'moved-card', component: 'Tag', contractDigest: DIGESTS.Tag, props: { values: { label: 'Now tag' } },
    }])]);
    const resR3 = checkFocusArtifact(revKindChanged, { contractSnapshot: dsSnapshot, skipReadability: true, previousManifest: manifest1 });
    expect(resR3.ok).toBe(false);
    if (!resR3.ok) expect(resR3.issues).toContainEqual(expect.objectContaining({ code: 'focus-anchor-kind-changed', path: '$.sections[1].slots.body[0].id' }));

    // R4: reusing retired-tag in rev 3 refuses.
    const manifest2 = buildFocusArtifactManifest({
      document: check2.document, previousManifest: manifest1,
      renderer: { name: 'r', version: '1', entry: 'index.html', digest: DIGESTS.Card, files: [], capabilities: [] },
      validator: { name: 'v', version: '1', digest: DIGESTS.Card },
      generator: { name: 'g', version: '1' },
      createdAt: '2026-01-02T00:00:00Z',
    });
    const rev3 = dossierV21([cardNode('root-1', [{ kind: 'component', id: 'retired-tag', component: 'Tag', contractDigest: DIGESTS.Tag, props: { values: { label: 'Back' } } }]), cardNode('root-2', [cardNode('moved-card')])]);
    const resR4 = checkFocusArtifact(rev3, { contractSnapshot: dsSnapshot, skipReadability: true, previousManifest: manifest2 });
    expect(resR4.ok).toBe(false);
    if (!resR4.ok) expect(resR4.issues).toContainEqual(expect.objectContaining({ code: 'focus-anchor-reused', path: '$.sections[0].slots.body[0].id' }));

    // R6: nested component id equal to doc.ref refuses.
    const r6Doc = dossierV21([cardNode('root-1', [cardNode('ref-collide')])], { ref: 'ref-collide' });
    const resR6 = checkFocusArtifact(r6Doc, { contractSnapshot: dsSnapshot, skipReadability: true });
    expect(resR6.ok).toBe(false);
    if (!resR6.ok) expect(resR6.issues).toContainEqual(expect.objectContaining({ code: 'focus-anchor-equals-document-ref', path: '$.sections[0].slots.body[0].id' }));
  });

  it('integrates end-to-end with F1-H3 verifyContractSnapshot and leaves v2.0 unchanged', () => {
    const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const hash = (v: unknown) => `sha256:${createHash('sha256').update(canonicalizeSnapshotJson(json(v))).digest('hex')}`;
    const opaque = `sha256:${'0'.repeat(64)}`;
    const cardDef = {
      id: 'SampleCard', adapterDigest: opaque, status: 'admissible', reason: 'Fictitious',
      propsSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
      slots: [{ name: 'body', min: 0, max: 4, children: ['SampleCard'], text: true }],
    };
    const contract = { ...cardDef, contractDigest: hash(cardDef) };
    const body = { format: 'ds-contract-snapshot/v1', id: 'example.orchard', version: '1.0.0', runtimeDigest: opaque, contracts: [contract] };
    const ref = { id: body.id, version: body.version, digest: hash(body) };
    const snapshot = { ...body, snapshotDigest: ref.digest };
    const doc = dossierV21([
      { kind: 'component', id: 'outer', component: 'SampleCard', contractDigest: contract.contractDigest, props: { values: {} }, slots: { body: [{ kind: 'text', text: 'Ok' }] } },
    ], { contractSnapshot: ref });
    const manifest = { contractSnapshot: ref, components: [{ id: 'SampleCard', contractDigest: contract.contractDigest }] };

    expect(verifyContractSnapshot(json(snapshot), json(doc), json(manifest), { approvedSnapshots: [ref] })).toEqual(ref);
    expect(validateDecisionDossierDocument(doc, { contractSnapshot: snapshot }).ok).toBe(true);

    // v2.0 still refuses component sections and contractSnapshot.
    const v2Doc = { ...doc, schemaVersion: 2 };
    expect(validateDecisionDossierDocument(v2Doc, { contractSnapshot: snapshot }).ok).toBe(false);
  });
});
