import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalizeSnapshotJson } from '../src/contract-snapshot/index.js';
import {
  validateDecisionDossierDocument,
  type ApprovedContract,
  type ApprovedContractSnapshot,
} from '../src/validation/index.js';

const jsonBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const jcsDigest = (v: unknown) => `sha256:${createHash('sha256').update(canonicalizeSnapshotJson(jsonBytes(v))).digest('hex')}`;
const opaqueDigest = (tag: string) => `sha256:${createHash('sha256').update(tag).digest('hex')}`;

type RawContract = Omit<ApprovedContract, 'contractDigest'> & { readonly adapterDigest: string; readonly reason: string };

const buildSnapshot = (defs: readonly RawContract[]) => {
  const contracts = defs.map(def => ({ ...def, contractDigest: jcsDigest(def) }));
  const body = { format: 'ds-contract-snapshot/v1', id: 'sentropic.focus.preact', version: '1.0.0', runtimeDigest: opaqueDigest('runtime:focus-preact'), contracts };
  const snapshotDigest = jcsDigest(body);
  const digests: Record<string, string> = { snapshot: snapshotDigest, ...Object.fromEntries(contracts.map(c => [c.id, c.contractDigest])) };
  return { snapshot: { ...body, snapshotDigest } satisfies ApprovedContractSnapshot, digests };
};

const dsDefs = (): RawContract[] => [
  {
    id: 'Card', adapterDigest: opaqueDigest('adapter:Card'), status: 'admissible', reason: 'Declarative content',
    propsSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 160 },
        subtitle: { type: 'string', maxLength: 240 },
        interactive: { type: 'boolean' },
      },
      required: ['title'],
    },
    slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }],
  },
  {
    id: 'DataTable', adapterDigest: opaqueDigest('adapter:DataTable'), status: 'admissible-with-actions', reason: 'Local sort and filter',
    propsSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        columns: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 } },
        rows: { type: 'array', maxItems: 1000, items: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } } },
        caption: { type: 'string', maxLength: 240 },
      },
      required: ['columns', 'rows'],
    },
  },
  {
    id: 'Tabs', adapterDigest: opaqueDigest('adapter:Tabs'), status: 'admissible-with-actions', reason: 'Local active-tab Signal',
    propsSchema: {
      type: 'object', additionalProperties: false,
      properties: { labels: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 80 } } },
      required: ['labels'],
    },
    slots: [{ name: 'panels', min: 1, max: 8, children: ['Card', 'DataTable', 'Tag', 'Tile'], text: false }],
  },
  {
    id: 'Tag', adapterDigest: opaqueDigest('adapter:Tag'), status: 'admissible', reason: 'Declarative label',
    propsSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 80 },
        tone: { enum: ['error', 'info', 'neutral', 'success', 'warning'] },
        size: { enum: ['md', 'sm'] },
      },
      required: ['label'],
    },
  },
  {
    id: 'Tile', adapterDigest: opaqueDigest('adapter:Tile'), status: 'admissible', reason: 'Declarative content and local asset',
    propsSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 160 },
        description: { type: 'string', maxLength: 512 },
        variant: { enum: ['selectable', 'static'] },
        selected: { type: 'boolean' },
        image: { type: 'object', additionalProperties: false, properties: { assetId: { type: 'string', maxLength: 128 } }, required: ['assetId'] },
      },
      required: ['title'],
    },
    assetProps: [{ path: '/props/values/image', mediaTypes: ['image/png', 'image/webp'] }],
  },
];

const { snapshot: dsSnapshot, digests: D } = buildSnapshot(dsDefs());

const dossier = (sections: unknown[], snap: ApprovedContractSnapshot = dsSnapshot) => ({
  ref: 'dossier:fictitious-h4',
  subject: 'fictitious-h4',
  title: 'Fictitious Focus v2.1 dossier',
  hash: 'h4-hash',
  cursor: 'c1',
  schemaVersion: 2.1,
  contractSnapshot: { id: snap.id, version: snap.version, digest: snap.snapshotDigest },
  sections,
  interactions: [],
  provenance: { source: 'example:fictitious', readAt: '2026-01-01T00:00:00Z' },
  amendmentTrace: [],
  sources: [],
  citations: [],
  evidenceGroups: [],
  annexes: [],
});

const demoSections = (): Record<string, unknown>[] => [
  {
    kind: 'component', id: 'card-decision', component: 'Card', contractDigest: D.Card,
    props: { values: { title: 'Decision requested', subtitle: 'Three fictitious options evaluated' } },
    slots: {
      body: [
        'Adopt the offline kit for fictitious dossier reading.',
        { kind: 'component', id: 'tag-risk', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Moderate risk', tone: 'warning', size: 'md' } } },
        { kind: 'component', id: 'tag-status', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Ready', tone: 'success', size: 'sm' } } },
      ],
    },
  },
  {
    kind: 'component', id: 'tile-coverage', component: 'Tile', contractDigest: D.Tile,
    props: { values: { title: 'Contract coverage', description: 'Five F1 contracts', variant: 'static', image: { assetId: 'summary-image' } } },
  },
  {
    kind: 'component', id: 'tile-weight', component: 'Tile', contractDigest: D.Tile,
    props: { values: { title: 'Export weight', description: 'Offline bundle', variant: 'static' } },
  },
  {
    kind: 'component', id: 'tile-latency', component: 'Tile', contractDigest: D.Tile,
    props: { values: { title: 'Open latency', description: 'Immediate read', variant: 'static' } },
  },
  {
    kind: 'component', id: 'datatable-options', component: 'DataTable', contractDigest: D.DataTable,
    caption: 'Comparison of fictitious options',
    props: {
      values: {
        columns: ['Option', 'Cost', 'Risk', 'Reversible'],
        rows: [
          ['Standalone HTML', 'Low', 'Low', 'Yes'],
          ['Render service', 'High', 'High', 'No'],
        ],
      },
      state: { query: '', sortOrder: { column: 'Option', direction: 'asc' } },
      on: {
        sort: { action: 'sort', state: 'sortOrder', value: { from: 'event' } },
        filter: { action: 'filter', state: 'query', value: { from: 'event' } },
      },
    },
  },
  {
    kind: 'component', id: 'tabs-evidence', component: 'Tabs', contractDigest: D.Tabs,
    accessibleName: 'Dossier evidence',
    props: {
      values: { labels: ['Compliance', 'Performance'] },
      state: { active: 0 },
      on: { 'tab-change': { action: 'set', state: 'active', value: { from: 'event' } } },
    },
    slots: {
      panels: [
        {
          kind: 'component', id: 'card-compliance', component: 'Card', contractDigest: D.Card,
          props: { values: { title: 'Compliance', subtitle: 'Offline checks' } },
          slots: { body: ['No remote requests.'] },
        },
        {
          kind: 'component', id: 'card-performance', component: 'Card', contractDigest: D.Card,
          props: { values: { title: 'Performance', subtitle: 'Reproducible timings' } },
          slots: { body: ['Only used adapters bundled.'] },
        },
      ],
    },
  },
];

const demoAssets = { 'summary-image': { mediaType: 'image/png' } } as const;

describe('F1-H4a: closed component props, meta-schema admission, unsafe refusal, and local assets', () => {
  it('accepts dossier.demo.json structure and refuses DS negative-prop.json, negative-slot.json, and negative-depth.json at exact paths', () => {
    const okRes = validateDecisionDossierDocument(dossier(demoSections()), {
      contractSnapshot: dsSnapshot,
      assetInventory: demoAssets,
    });
    expect(okRes.ok).toBe(true);

    // DS negative-prop.json: Tag size "xl" violates enum ["md", "sm"].
    const negPropSections = demoSections();
    (((negPropSections[0]!.slots as { body: Record<string, unknown>[] }).body[1]!.props as { values: Record<string, unknown> }).values).size = 'xl';
    const negProp = validateDecisionDossierDocument(dossier(negPropSections), {
      contractSnapshot: dsSnapshot,
      assetInventory: demoAssets,
    });
    expect(negProp.ok).toBe(false);
    if (!negProp.ok) {
      expect(negProp.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_PROP_INVALID',
        path: '$.sections[0].slots.body[1].props.values.size',
      }));
    }

    // DS negative-slot.json: undeclared slot "footnote" on Tile.
    const negSlotSections = demoSections();
    negSlotSections[1] = { ...negSlotSections[1], slots: { footnote: ['Outside slot.'] } };
    const negSlot = validateDecisionDossierDocument(dossier(negSlotSections), {
      contractSnapshot: dsSnapshot,
      assetInventory: demoAssets,
    });
    expect(negSlot.ok).toBe(false);
    if (!negSlot.ok) {
      expect(negSlot.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_SLOT_UNKNOWN',
        path: '$.sections[1].slots.footnote',
      }));
    }

    // DS negative-depth.json: 7th section nests Cards to depth 9 (> 8).
    let deepCard: Record<string, unknown> = { kind: 'component', id: 'card-depth-9', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Depth 9' } }, slots: { body: ['Leaf'] } };
    for (let lvl = 8; lvl >= 1; lvl--) {
      deepCard = { kind: 'component', id: `card-depth-${lvl}`, component: 'Card', contractDigest: D.Card, props: { values: { title: `Depth ${lvl}` } }, slots: { body: [deepCard] } };
    }
    const negDepth = validateDecisionDossierDocument(dossier([...demoSections(), deepCard]), {
      contractSnapshot: dsSnapshot,
      assetInventory: demoAssets,
    });
    expect(negDepth.ok).toBe(false);
    if (!negDepth.ok) {
      expect(negDepth.issues[0]).toMatchObject({ code: 'LIMIT_SECTION_DEPTH', path: '$.sections[6].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0].slots.body[0]' });
    }
  });

  it('enforces section 4 closed meta-schema (types, bounds, recursive additionalProperties:false, no regex, unions, snapshot-only authority)', () => {
    // Missing required prop, undeclared prop (root and nested), maxLength, maxItems.
    const badTag = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 't1', component: 'Tag', contractDigest: D.Tag, props: { values: { extra: 1 } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(badTag.ok).toBe(false);
    if (!badTag.ok) {
      expect(badTag.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.extra' }));
      expect(badTag.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.label' }));
    }

    // Nested additionalProperties:false on Tile.image.
    const badNested = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti1', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'Ok', image: { assetId: 'summary-image', extra: true } } } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: demoAssets });
    expect(badNested.ok).toBe(false);
    if (!badNested.ok) {
      expect(badNested.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.image.extra' }));
    }

    // String maxLength (Unicode scalar values) and array maxItems.
    const tooLongLabel = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 't2', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'a'.repeat(81) } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(tooLongLabel.ok).toBe(false);
    if (!tooLongLabel.ok) {
      expect(tooLongLabel.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.label' }));
    }

    const tooManyLabels = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'tb1', component: 'Tabs', contractDigest: D.Tabs,
        props: { values: { labels: Array.from({ length: 9 }, (_, i) => `L${i}`) } },
        slots: { panels: [{ kind: 'component', id: 'p0', component: 'Card', contractDigest: D.Card, props: { values: { title: 'C' } } }] },
      },
    ]), { contractSnapshot: dsSnapshot });
    expect(tooManyLabels.ok).toBe(false);
    if (!tooManyLabels.ok) {
      expect(tooManyLabels.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.labels' }));
    }

    // Snapshot admission rejects: open object, regex pattern, array without maxItems, overlapping integer|number union, optional discriminant union, non-object propsSchema.
    const badSchemas: unknown[] = [
      { type: 'object', additionalProperties: true, properties: {}, required: [] },
      { type: 'object', additionalProperties: false, properties: { x: { type: 'string', maxLength: 10, pattern: '^[a-z]+$' } }, required: [] },
      { type: 'object', additionalProperties: false, properties: { a: { type: 'array', items: { type: 'string', maxLength: 5 } } }, required: [] },
      { type: 'object', additionalProperties: false, properties: { n: { oneOf: [{ type: 'integer', minimum: 0, maximum: 5 }, { type: 'number', minimum: 6, maximum: 10 }] } }, required: [] },
      {
        type: 'object', additionalProperties: false,
        properties: {
          u: {
            oneOf: [
              { type: 'object', additionalProperties: false, properties: { kind: { const: 'a' } }, required: [] },
              { type: 'object', additionalProperties: false, properties: { kind: { const: 'b' } }, required: ['kind'] },
            ],
          },
        },
        required: [],
      },
      { type: 'string', maxLength: 10 },
    ];
    for (const badPropsSchema of badSchemas) {
      const { snapshot, digests } = buildSnapshot([{
        id: 'Widget', adapterDigest: opaqueDigest('adapter:Widget'), status: 'admissible', reason: 'Test',
        propsSchema: badPropsSchema,
      }]);
      const res = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: 'w1', component: 'Widget', contractDigest: digests.Widget, props: { values: {} } },
      ], snapshot), { contractSnapshot: snapshot });
      expect(res.ok, `should reject schema ${JSON.stringify(badPropsSchema)}`).toBe(false);
      if (!res.ok) expect(res.issues[0]?.code).toBe('COMPONENT_SCHEMA_INVALID');
    }

    // Valid type-disjoint union (string | boolean) and discriminated object union accepted and validated.
    const { snapshot: unionSnap, digests: uD } = buildSnapshot([{
      id: 'Metric', adapterDigest: opaqueDigest('adapter:Metric'), status: 'admissible', reason: 'Union test',
      propsSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          flag: { oneOf: [{ type: 'boolean' }, { type: 'string', maxLength: 16 }] },
          mode: {
            oneOf: [
              { type: 'object', additionalProperties: false, properties: { kind: { const: 'count' }, n: { type: 'integer', minimum: 0, maximum: 100 } }, required: ['kind', 'n'] },
              { type: 'object', additionalProperties: false, properties: { kind: { const: 'none' }, note: { type: 'null' } }, required: ['kind', 'note'] },
            ],
          },
        },
        required: ['flag', 'mode'],
      },
    }]);
    expect(validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'm1', component: 'Metric', contractDigest: uD.Metric, props: { values: { flag: true, mode: { kind: 'count', n: 42 } } } },
    ], unionSnap), { contractSnapshot: unionSnap }).ok).toBe(true);

    const badUnionVal = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'm2', component: 'Metric', contractDigest: uD.Metric, props: { values: { flag: 'ok', mode: { kind: 'count', n: 42.5 } } } },
    ], unionSnap), { contractSnapshot: unionSnap });
    expect(badUnionVal.ok).toBe(false);
    if (!badUnionVal.ok) {
      expect(badUnionVal.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.mode.n' }));
    }

    // Document-supplied propsSchema is never trusted and is refused.
    const docOverride = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 't-spoof', component: 'Tag', contractDigest: D.Tag,
        propsSchema: { type: 'object', additionalProperties: true, properties: {}, required: [] },
        props: { values: { label: 'Ok' } },
      },
    ]), { contractSnapshot: dsSnapshot });
    expect(docOverride.ok).toBe(false);
  });

  it('refuses unsafe non-declarative values, enforces local asset inventory, and produces stable diagnostic order', () => {
    const unsafeValues: unknown[] = [
      () => 'nope',
      '{{state.query}}',
      '${window.location}',
      '<script>alert(1)</script>',
      'color: red; background: blue',
      '.card { color: red }',
      'https://remote.example/pic.png',
      'javascript:alert(1)',
    ];
    for (const badVal of unsafeValues) {
      const res = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: 'u1', component: 'Tag', contractDigest: D.Tag, props: { values: { label: badVal } } },
      ]), { contractSnapshot: dsSnapshot });
      expect(res.ok, `should refuse unsafe value ${String(badVal)}`).toBe(false);
      if (!res.ok) {
        expect(res.issues).toContainEqual(expect.objectContaining({
          code: 'COMPONENT_PROP_UNSAFE',
          path: '$.sections[0].props.values.label',
        }));
      }
    }

    // Asset-typed prop: absent optional permitted, unknown assetId refused, wrong mediaType refused.
    const unknownAsset = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti-miss', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'unknown-asset' } } } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: demoAssets });
    expect(unknownAsset.ok).toBe(false);
    if (!unknownAsset.ok) {
      expect(unknownAsset.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_ASSET_UNKNOWN',
        path: '$.sections[0].props.values.image.assetId',
      }));
    }

    const badMime = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti-mime', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'bad-svg' } } } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: { 'bad-svg': { mediaType: 'image/svg+xml' } } });
    expect(badMime.ok).toBe(false);
    if (!badMime.ok) {
      expect(badMime.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_ASSET_MEDIA_TYPE',
        path: '$.sections[0].props.values.image.assetId',
      }));
    }

    // Stable diagnostic order regardless of object key insertion order.
    const permA = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'o1', component: 'Tag', contractDigest: D.Tag, props: { values: { zExtra: 1, aExtra: 2, size: 'xl' } } },
    ]), { contractSnapshot: dsSnapshot });
    const permB = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'o1', component: 'Tag', contractDigest: D.Tag, props: { values: { size: 'xl', aExtra: 2, zExtra: 1 } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(permA.ok).toBe(false);
    expect(permB.ok).toBe(false);
    if (!permA.ok && !permB.ok) expect(permA.issues).toEqual(permB.issues);
  });
});
