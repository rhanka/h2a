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
  validateDecisionDossierSemantics,
  validateDecisionDossierStructure,
  type ApprovedContractSnapshot,
} from '../src/validation/index.js';
import { decisionDossierFixture } from './fixture.data.js';
import { evidenceFixture } from '../../h2a/focus-kit/test/evidence-fixtures.mjs';

const require = createRequire(import.meta.url);
const jsonBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const jcsDigest = (v: unknown) => `sha256:${createHash('sha256').update(canonicalizeSnapshotJson(jsonBytes(v))).digest('hex')}`;
const opaqueDigest = (tag: string) => `sha256:${createHash('sha256').update(tag).digest('hex')}`;

const buildGeneratedSnapshot = () => {
  const defs = [
    {
      id: 'Card', adapterDigest: opaqueDigest('adapter:Card'), status: 'admissible', reason: 'Declarative content',
      propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 160 }, subtitle: { type: 'string', maxLength: 240 }, id: { type: 'string', maxLength: 128 } }, required: ['title'] },
      slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }],
    },
    {
      id: 'DataTable', adapterDigest: opaqueDigest('adapter:DataTable'), status: 'admissible-with-actions', reason: 'Local sort and filter',
      propsSchema: { type: 'object', additionalProperties: false, properties: { columns: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', maxLength: 64 } }, rows: { type: 'array', maxItems: 1000, items: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } } } }, required: ['columns', 'rows'] },
      signals: [
        { name: 'query', bind: 'filter', schema: { type: 'string', maxLength: 256 } },
        { name: 'sortOrder', bind: 'sort', schema: { type: 'object', additionalProperties: false, properties: { column: { type: 'string', maxLength: 64 }, direction: { enum: ['asc', 'desc'] } }, required: ['column', 'direction'] } },
      ],
      events: [
        { name: 'filter', payloadSchema: { type: 'string', maxLength: 256 }, actions: [{ action: 'filter', state: 'query' }] },
        { name: 'sort', payloadSchema: { type: 'object', additionalProperties: false, properties: { column: { type: 'string', maxLength: 64 }, direction: { enum: ['asc', 'desc'] } }, required: ['column', 'direction'] }, actions: [{ action: 'sort', state: 'sortOrder' }] },
      ],
    },
    {
      id: 'Tabs', adapterDigest: opaqueDigest('adapter:Tabs'), status: 'admissible-with-actions', reason: 'Local active-tab Signal',
      propsSchema: { type: 'object', additionalProperties: false, properties: { labels: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', maxLength: 80 } } }, required: ['labels'] },
      slots: [{ name: 'panels', min: 1, max: 8, children: ['Card', 'DataTable', 'Tag', 'Tile'], text: false }],
      signals: [{ name: 'active', bind: 'activeTab', schema: { type: 'integer', minimum: 0, maximum: 7 } }],
      events: [{ name: 'tab-change', payloadSchema: { type: 'integer', minimum: 0, maximum: 7 }, actions: [{ action: 'set', state: 'active' }] }],
    },
    {
      id: 'Tag', adapterDigest: opaqueDigest('adapter:Tag'), status: 'admissible', reason: 'Declarative label',
      propsSchema: { type: 'object', additionalProperties: false, properties: { label: { type: 'string', maxLength: 80 }, tone: { enum: ['error', 'info', 'neutral', 'success', 'warning'] }, size: { enum: ['md', 'sm'] } }, required: ['label'] },
    },
    {
      id: 'Tile', adapterDigest: opaqueDigest('adapter:Tile'), status: 'admissible', reason: 'Declarative content',
      propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', maxLength: 160 }, variant: { enum: ['selectable', 'static'] } }, required: ['title'] },
    },
  ] as const;
  const contracts = defs.map(def => ({ ...def, contractDigest: jcsDigest(def) }));
  const body = { format: 'ds-contract-snapshot/v1', id: 'sentropic.focus.preact', version: '1.0.0', runtimeDigest: opaqueDigest('runtime:focus-preact'), contracts };
  const snapshotDigest = jcsDigest(body);
  const digests = Object.fromEntries(contracts.map(c => [c.id, c.contractDigest])) as Record<'Card' | 'DataTable' | 'Tabs' | 'Tag' | 'Tile', string>;
  return { snapshot: { ...body, snapshotDigest } satisfies ApprovedContractSnapshot, digests: { snapshot: snapshotDigest, ...digests } };
};

const { snapshot: dsSnapshot, digests: DIGESTS } = buildGeneratedSnapshot();

const cardNode = (id: string, body?: unknown[]) => ({
  kind: 'component', id, component: 'Card', contractDigest: DIGESTS.Card,
  props: { values: { title: `Card ${id}` } },
  ...(body !== undefined ? { slots: { body } } : {}),
});

const nestedCards = (depth: number, leafText = true): Record<string, unknown> => {
  let current: Record<string, unknown> = cardNode(
    `card-depth-${depth}`,
    leafText ? ['Leaf content.'] : undefined,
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
        'Fictitious overview paragraph.',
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
        cardNode('card-compliance', ['Offline checks.']),
        cardNode('card-performance', ['Reproducible timings.']),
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

const compileV21Schema = () => {
  const Ajv2020 = require('ajv/dist/2020.js');
  const v20 = require('../schemas/decision-dossier-document.v2.0.schema.json');
  const v2 = require('../schemas/decision-dossier-document.v2.schema.json');
  const v21 = require('../schemas/decision-dossier-document.v2.1.schema.json');
  return new Ajv2020({ strict: false }).addSchema([v20, v2]).compile(v21);
};

describe('F1-H2: closed recursive component section and SlotChild', () => {
  it('accepts plain string slot children and refuses legacy {kind:"text"} objects in validator and schema', () => {
    const doc = dossierV21(demoSections());
    const result = validateDecisionDossierDocument(doc, { contractSnapshot: dsSnapshot });
    expect(result).toEqual({ ok: true, value: doc });

    const validate = compileV21Schema();
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ ...doc, sections: [{ ...cardNode('c1'), extraField: true }] })).toBe(false);

    // Spec correction (B): SlotChild ::= Component | String; {kind:"text"} objects MUST be refused.
    const legacyTextDoc = dossierV21([cardNode('c1', [{ kind: 'text', text: 'Legacy object' }])]);
    expect(validate(legacyTextDoc)).toBe(false);
    const legacyRes = validateDecisionDossierDocument(legacyTextDoc, { contractSnapshot: dsSnapshot });
    expect(legacyRes.ok).toBe(false);
    if (!legacyRes.ok) {
      expect(legacyRes.issues).toContainEqual(expect.objectContaining({
        code: 'SECTION_KIND_INVALID',
        path: '$.sections[0].slots.body[0].kind',
      }));
    }

    // Slot string exceeding 16384 scalar values refuses in both schema and validator.
    const tooLong = dossierV21([cardNode('c-long', ['x'.repeat(16385)])]);
    expect(validate(tooLong)).toBe(false);
    const longRes = validateDecisionDossierDocument(tooLong, { contractSnapshot: dsSnapshot });
    expect(longRes.ok).toBe(false);
    if (!longRes.ok) expect(longRes.issues).toContainEqual(expect.objectContaining({ path: '$.sections[0].slots.body[0]' }));
  });

  it('requires document contractSnapshot whenever components are present and checks exact equality with approved snapshot', () => {
    const validate = compileV21Schema();
    const { contractSnapshot: _omitted, ...withoutSnap } = dossierV21([cardNode('c1')]);

    // Missing document contractSnapshot MUST be refused even when options.contractSnapshot is supplied.
    expect(validate(withoutSnap)).toBe(false);
    const missingRes = validateDecisionDossierDocument(withoutSnap, { contractSnapshot: dsSnapshot });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.issues).toContainEqual(expect.objectContaining({
        code: 'SNAPSHOT_REF_MISMATCH',
        path: '$.contractSnapshot',
      }));
    }

    // Mismatch on id, version, or digest MUST be refused.
    for (const badSnap of [
      { id: 'other.snapshot', version: dsSnapshot.version, digest: dsSnapshot.snapshotDigest },
      { id: dsSnapshot.id, version: '2.0.0', digest: dsSnapshot.snapshotDigest },
      { id: dsSnapshot.id, version: dsSnapshot.version, digest: DIGESTS.Card },
    ]) {
      const mismatch = validateDecisionDossierDocument(
        dossierV21([cardNode('c1')], { contractSnapshot: badSnap }),
        { contractSnapshot: dsSnapshot },
      );
      expect(mismatch.ok).toBe(false);
      if (!mismatch.ok) {
        expect(mismatch.issues).toContainEqual(expect.objectContaining({
          code: 'SNAPSHOT_REF_MISMATCH',
          path: '$.contractSnapshot',
        }));
      }
    }

    // Componentless v2.1 dossier without contractSnapshot remains valid in both schema and validator.
    const { contractSnapshot: _none, ...proseOnly } = dossierV21([
      { kind: 'prose', id: 'p1', targetRef: 'p1', markdown: 'Plain prose.' },
    ]);
    expect(validate(proseOnly), JSON.stringify(validate.errors)).toBe(true);
    expect(validateDecisionDossierDocument(proseOnly).ok).toBe(true);
  });

  it('maintains exact schema/validator parity for contractSnapshot.id grammar', () => {
    const validate = compileV21Schema();
    const validIds = ['sentropic.focus.preact', 'a', 'a1-b.c2-d', `${'a'.repeat(63)}.${'b'.repeat(63)}`];
    const invalidIds = ['', 'Sentropic.focus', '1abc', 'bad_underscore', 'a..b', '.a', 'a.', 'a'.repeat(64), `${'a'.repeat(63)}.${'b'.repeat(63)}.c`, 'bad id'];

    for (const id of validIds) {
      const doc = dossierV21([], { contractSnapshot: { id, version: '1.0.0', digest: DIGESTS.snapshot } });
      expect(validate(doc), `schema should accept id=${id}`).toBe(true);
      expect(validateDecisionDossierDocument(doc).ok, `validator should accept id=${id}`).toBe(true);
    }
    for (const id of invalidIds) {
      const doc = dossierV21([], { contractSnapshot: { id, version: '1.0.0', digest: DIGESTS.snapshot } });
      expect(validate(doc), `schema should refuse id=${id}`).toBe(false);
      const res = validateDecisionDossierDocument(doc);
      expect(res.ok, `validator should refuse id=${id}`).toBe(false);
      if (!res.ok) expect(res.issues).toContainEqual(expect.objectContaining({ code: 'SNAPSHOT_REF_MISMATCH', path: '$.contractSnapshot' }));
    }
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
    ((nestedBad[0]!.slots as { body: unknown[] }).body[1] as Record<string, unknown>).contractDigest = DIGESTS.Card;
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

  it('refuses undeclared slots, forbidden slot text, disallowed slot children, and slot cardinality bounds', () => {
    const sections = demoSections();
    sections[1] = { ...sections[1], slots: { footnote: ['Outside slot.'] } };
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
      slots: { panels: ['Forbidden text'] },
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

    // Cardinality: Tabs without slots, with empty slots {}, or with panels: [] (min: 1).
    for (const tabsVariant of [
      { kind: 'component', id: 'tabs-no-slots', component: 'Tabs', contractDigest: DIGESTS.Tabs, props: { values: { labels: ['A'] } } },
      { kind: 'component', id: 'tabs-empty-slots', component: 'Tabs', contractDigest: DIGESTS.Tabs, props: { values: { labels: ['A'] } }, slots: {} },
      { kind: 'component', id: 'tabs-empty-panels', component: 'Tabs', contractDigest: DIGESTS.Tabs, props: { values: { labels: ['A'] } }, slots: { panels: [] } },
    ]) {
      const res = validateDecisionDossierDocument(dossierV21([tabsVariant]), { contractSnapshot: dsSnapshot });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_SLOT_CARDINALITY', path: '$.sections[0].slots.panels' }));
    }

    // Cardinality: Tabs with 8 panels accepted, 9 panels refused (max: 8).
    const tabs8 = { kind: 'component', id: 'tabs-8', component: 'Tabs', contractDigest: DIGESTS.Tabs, props: { values: { labels: ['A'] }, state: { active: 0 } }, slots: { panels: Array.from({ length: 8 }, (_, i) => cardNode(`p-${i}`)) } };
    expect(validateDecisionDossierDocument(dossierV21([tabs8]), { contractSnapshot: dsSnapshot }).ok).toBe(true);
    const tabs9 = { ...tabs8, id: 'tabs-9', slots: { panels: Array.from({ length: 9 }, (_, i) => cardNode(`p-${i}`)) } };
    const tabs9Res = validateDecisionDossierDocument(dossierV21([tabs9]), { contractSnapshot: dsSnapshot });
    expect(tabs9Res.ok).toBe(false);
    if (!tabs9Res.ok) expect(tabs9Res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_SLOT_CARDINALITY', path: '$.sections[0].slots.panels' }));

    // Cardinality: Card with 16 body items accepted, 17 body items refused (max: 16).
    expect(validateDecisionDossierDocument(dossierV21([cardNode('card-16', Array.from({ length: 16 }, (_, i) => `item ${i}`))]), { contractSnapshot: dsSnapshot }).ok).toBe(true);
    const card17Res = validateDecisionDossierDocument(dossierV21([cardNode('card-17', Array.from({ length: 17 }, (_, i) => `item ${i}`))]), { contractSnapshot: dsSnapshot });
    expect(card17Res.ok).toBe(false);
    if (!card17Res.ok) expect(card17Res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_SLOT_CARDINALITY', path: '$.sections[0].slots.body' }));

    // Cardinality on nested component: Tabs inside Card missing panels.
    const nestedMissing = validateDecisionDossierDocument(dossierV21([
      cardNode('outer-card', [{ kind: 'component', id: 'nested-tabs', component: 'Tabs', contractDigest: DIGESTS.Tabs, props: { values: { labels: ['A'] } } }]),
    ]), { contractSnapshot: dsSnapshot });
    expect(nestedMissing.ok).toBe(false);
    if (!nestedMissing.ok) expect(nestedMissing.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_SLOT_CARDINALITY', path: '$.sections[0].slots.body[0].slots.panels' }));
  });

  it('refuses unknown components, missing approved snapshot, needs-work, and invalid resource IDs; accepts injective ui:// IDs', () => {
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

  it('enforces global anchor index and R1-R6 across nested slots before reference resolution in v2.1', () => {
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

    const propIdDoc = dossierV21([
      { kind: 'component', id: 'card-a', component: 'Card', contractDigest: DIGESTS.Card, props: { values: { title: 'A', id: 'card-b' } } },
      cardNode('card-b'),
    ]);
    expect(validateDecisionDossierDocument(propIdDoc, { contractSnapshot: dsSnapshot }).ok).toBe(true);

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

    const rev2 = dossierV21([cardNode('root-1'), cardNode('root-2', [cardNode('moved-card')])]);
    const check2 = checkFocusArtifact(rev2, { contractSnapshot: dsSnapshot, skipReadability: true, previousManifest: manifest1 });
    expect(check2.ok).toBe(true);
    if (!check2.ok) return;
    expect(check2.retiredRefs).toEqual(['retired-tag']);

    const revKindChanged = dossierV21([cardNode('root-1'), cardNode('root-2', [{
      kind: 'component', id: 'moved-card', component: 'Tag', contractDigest: DIGESTS.Tag, props: { values: { label: 'Now tag' } },
    }])]);
    const resR3 = checkFocusArtifact(revKindChanged, { contractSnapshot: dsSnapshot, skipReadability: true, previousManifest: manifest1 });
    expect(resR3.ok).toBe(false);
    if (!resR3.ok) expect(resR3.issues).toContainEqual(expect.objectContaining({ code: 'focus-anchor-kind-changed', path: '$.sections[1].slots.body[0].id' }));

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

    const r6Doc = dossierV21([cardNode('root-1', [cardNode('ref-collide')])], { ref: 'ref-collide' });
    const resR6 = checkFocusArtifact(r6Doc, { contractSnapshot: dsSnapshot, skipReadability: true });
    expect(resR6.ok).toBe(false);
    if (!resR6.ok) expect(resR6.issues).toContainEqual(expect.objectContaining({ code: 'focus-anchor-equals-document-ref', path: '$.sections[0].slots.body[0].id' }));
  });

  it('preserves historical v1 and v2.0 diagnostic paths, priority, and exhaustiveness', () => {
    // v2.0 duplicate section path stays '$.sections', duplicate option path stays '$.sections.options'.
    const v2DupSec = evidenceFixture();
    v2DupSec.sections[1].id = v2DupSec.sections[0].id;
    const resSec = validateDecisionDossierDocument(v2DupSec);
    expect(resSec.ok).toBe(false);
    if (!resSec.ok) expect(resSec.issues).toEqual([expect.objectContaining({ code: 'duplicate_id', path: '$.sections' })]);

    const v2DupOpt = evidenceFixture();
    const optSet = v2DupOpt.sections.find((s: { kind: string }) => s.kind === 'optionSet');
    optSet.options[0].id = v2DupOpt.sections[0].id;
    const resOpt = validateDecisionDossierDocument(v2DupOpt);
    expect(resOpt.ok).toBe(false);
    if (!resOpt.ok) expect(resOpt.issues).toEqual([expect.objectContaining({ code: 'duplicate_id', path: '$.sections.options' })]);

    // v2.0 priority: source digest error still fires before annex duplicate_id.
    const v2Prio = evidenceFixture();
    v2Prio.sources[0].sha256 = '0'.repeat(64);
    v2Prio.annexes[0].id = v2Prio.sections[0].id;
    const resPrio = validateDecisionDossierDocument(v2Prio);
    expect(resPrio.ok).toBe(false);
    if (!resPrio.ok) expect(resPrio.issues[0]?.code).toBe('source_digest');

    // v1 exhaustiveness: duplicate_id MUST NOT suppress unresolved_target or evidence_mismatch.
    const v1Multi = JSON.parse(JSON.stringify(decisionDossierFixture));
    v1Multi.sections[1].id = v1Multi.sections[0].id;
    v1Multi.interactions[0].targetRef = 'ghost:missing';
    v1Multi.provenance.comprehensionEvidence.dossierHash = 'sha256:forged';
    const resV1 = validateDecisionDossierDocument(v1Multi);
    expect(resV1.ok).toBe(false);
    if (!resV1.ok) {
      const codes = resV1.issues.map(i => i.code);
      expect(codes).toContain('duplicate_id');
      expect(codes).toContain('unresolved_target');
      expect(codes).toContain('evidence_mismatch');
    }

    // v2.0 direct semantics exhaustiveness also preserves all semantic errors.
    const v2Sem = evidenceFixture();
    v2Sem.sections[1].id = v2Sem.sections[0].id;
    v2Sem.interactions = [{ name: 'amend', targetRef: 'ghost:missing', label: 'Amend', enabled: false }];
    const semCodes = validateDecisionDossierSemantics(v2Sem).map(i => i.code);
    expect(semCodes).toContain('duplicate_id');
    expect(semCodes).toContain('unresolved_target');
  });

  it('integrates end-to-end with F1-H3 verifyContractSnapshot and leaves v2.0 unchanged', () => {
    const ref = { id: dsSnapshot.id, version: dsSnapshot.version, digest: dsSnapshot.snapshotDigest };
    const doc = dossierV21([
      cardNode('outer', ['Ok']),
    ], { contractSnapshot: ref });
    const manifest = { contractSnapshot: ref, components: [{ id: 'Card', contractDigest: DIGESTS.Card }] };

    expect(verifyContractSnapshot(jsonBytes(dsSnapshot), jsonBytes(doc), jsonBytes(manifest), { approvedSnapshots: [ref] })).toEqual(ref);
    expect(validateDecisionDossierDocument(doc, { contractSnapshot: dsSnapshot }).ok).toBe(true);

    // v2.0 still refuses component sections and contractSnapshot.
    const v2Doc = { ...doc, schemaVersion: 2 };
    expect(validateDecisionDossierDocument(v2Doc, { contractSnapshot: dsSnapshot }).ok).toBe(false);
  });
});
