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
    signals: [
      { name: 'query', bind: 'filter', schema: { type: 'string', maxLength: 256 } },
      {
        name: 'sortOrder', bind: 'sort',
        schema: {
          type: 'object', additionalProperties: false,
          properties: { column: { type: 'string', minLength: 1, maxLength: 64 }, direction: { enum: ['asc', 'desc'] } },
          required: ['column', 'direction'],
        },
      },
    ],
    events: [
      { name: 'filter', payloadSchema: { type: 'string', maxLength: 256 }, actions: [{ action: 'filter', state: 'query' }] },
      {
        name: 'sort',
        payloadSchema: {
          type: 'object', additionalProperties: false,
          properties: { column: { type: 'string', minLength: 1, maxLength: 64 }, direction: { enum: ['asc', 'desc'] } },
          required: ['column', 'direction'],
        },
        actions: [{ action: 'sort', state: 'sortOrder' }],
      },
    ],
    checks: [
      { kind: 'member', value: '/props/state/sortOrder/column', array: '/props/values/columns' },
      { kind: 'rowWidth', rows: '/props/values/rows', columns: '/props/values/columns' },
      { kind: 'unique', path: '/props/values/columns' },
    ],
  },
  {
    id: 'Tabs', adapterDigest: opaqueDigest('adapter:Tabs'), status: 'admissible-with-actions', reason: 'Local active-tab Signal',
    propsSchema: {
      type: 'object', additionalProperties: false,
      properties: { labels: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 80 } } },
      required: ['labels'],
    },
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

const dossier = (sections: unknown[], snap: ApprovedContractSnapshot = dsSnapshot, extra: Record<string, unknown> = {}) => ({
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
  ...extra,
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

describe('F1-H4: closed component props, descriptors, checks, safety, and verified local assets', () => {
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
    const badTag = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 't1', component: 'Tag', contractDigest: D.Tag, props: { values: { extra: 1 } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(badTag.ok).toBe(false);
    if (!badTag.ok) {
      expect(badTag.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.extra' }));
      expect(badTag.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.label' }));
    }

    const badNested = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti1', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'Ok', image: { assetId: 'summary-image', extra: true } } } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: demoAssets });
    expect(badNested.ok).toBe(false);
    if (!badNested.ok) {
      expect(badNested.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.image.extra' }));
    }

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
        props: { values: { labels: Array.from({ length: 9 }, (_, i) => `L${i}`) }, state: { active: 0 } },
        slots: { panels: [{ kind: 'component', id: 'p0', component: 'Card', contractDigest: D.Card, props: { values: { title: 'C' } } }] },
      },
    ]), { contractSnapshot: dsSnapshot });
    expect(tooManyLabels.ok).toBe(false);
    if (!tooManyLabels.ok) {
      expect(tooManyLabels.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values.labels' }));
    }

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
      // Code-like prop name in schema refused at admission.
      { type: 'object', additionalProperties: false, properties: { onClick: { type: 'string', maxLength: 32 } }, required: [] },
      { type: 'object', additionalProperties: false, properties: { dangerouslySetInnerHTML: { type: 'string', maxLength: 32 } }, required: [] },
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

    // Document-supplied propsSchema and checks are never trusted.
    const docOverride = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 't-spoof', component: 'Tag', contractDigest: D.Tag,
        propsSchema: { type: 'object', additionalProperties: true, properties: {}, required: [] },
        props: { values: { label: 'Ok' } },
      },
    ]), { contractSnapshot: dsSnapshot });
    expect(docOverride.ok).toBe(false);
  });

  it('validates props.state and props.on recursively against declared signals and events (Blocker 1)', () => {
    // Stateless component refuses state and unknown events.
    const stateOnStateless = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 't-st', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Ok' }, state: { leaked: 1 } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(stateOnStateless.ok).toBe(false);
    if (!stateOnStateless.ok) expect(stateOnStateless.issues).toContainEqual(expect.objectContaining({ code: 'STATE_UNKNOWN', path: '$.sections[0].props.state' }));

    const onOnStateless = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 't-on', component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Ok' }, on: { click: { action: 'toggle', state: 'open' } } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(onOnStateless.ok).toBe(false);
    if (!onOnStateless.ok) expect(onOnStateless.issues).toContainEqual(expect.objectContaining({ code: 'EVENT_UNKNOWN', path: '$.sections[0].props.on.click' }));

    // Snapshot without signals/events rejects state/on on DataTable/Tabs.
    const statelessDefs = dsDefs().map(({ signals: _s, events: _e, checks: _c, ...rest }) => rest);
    const { snapshot: noSigSnap, digests: noSigD } = buildSnapshot(statelessDefs);
    const undeclaredState = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'dt-nosig', component: 'DataTable', contractDigest: noSigD.DataTable,
        props: {
          values: { columns: ['A'], rows: [['1']] },
          state: { query: '' },
          on: { filter: { action: 'filter', state: 'query', value: { from: 'event' } } },
        },
      },
    ], noSigSnap), { contractSnapshot: noSigSnap });
    expect(undeclaredState.ok).toBe(false);
    if (!undeclaredState.ok) {
      expect(undeclaredState.issues).toContainEqual(expect.objectContaining({ code: 'STATE_UNKNOWN', path: '$.sections[0].props.state' }));
      expect(undeclaredState.issues).toContainEqual(expect.objectContaining({ code: 'EVENT_UNKNOWN', path: '$.sections[0].props.on.filter' }));
    }

    // Missing declared signal, extra signal, invalid signal value.
    const missingSig = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'dt-miss', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['A'], rows: [['1']] }, state: { query: '' } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(missingSig.ok).toBe(false);
    if (!missingSig.ok) expect(missingSig.issues).toContainEqual(expect.objectContaining({ code: 'STATE_MISSING', path: '$.sections[0].props.state.sortOrder' }));

    const extraAndBadSig = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'tb-bad', component: 'Tabs', contractDigest: D.Tabs,
        props: { values: { labels: ['A'] }, state: { active: 99, ghost: true } },
        slots: { panels: [{ kind: 'component', id: 'p-1', component: 'Card', contractDigest: D.Card, props: { values: { title: 'P' } } }] },
      },
    ]), { contractSnapshot: dsSnapshot });
    expect(extraAndBadSig.ok).toBe(false);
    if (!extraAndBadSig.ok) {
      expect(extraAndBadSig.issues).toContainEqual(expect.objectContaining({ code: 'STATE_UNKNOWN', path: '$.sections[0].props.state.ghost' }));
      expect(extraAndBadSig.issues).toContainEqual(expect.objectContaining({ code: 'STATE_INVALID', path: '$.sections[0].props.state.active' }));
    }

    // Action grammar, permission, and value-source validation.
    const badAction = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'dt-act', component: 'DataTable', contractDigest: D.DataTable,
        props: {
          values: { columns: ['Option'], rows: [['A']] },
          state: { query: '', sortOrder: { column: 'Option', direction: 'asc' } },
          on: { sort: 'sortRows()', filter: { action: 'exportComments', format: 'json' } },
        },
      },
    ]), { contractSnapshot: dsSnapshot });
    expect(badAction.ok).toBe(false);
    if (!badAction.ok) {
      expect(badAction.issues).toContainEqual(expect.objectContaining({ code: 'ACTION_FORBIDDEN', path: '$.sections[0].props.on.sort' }));
      expect(badAction.issues).toContainEqual(expect.objectContaining({ code: 'ACTION_NOT_PERMITTED', path: '$.sections[0].props.on.filter' }));
    }

    // Rich actions: toggle, navigateAnchor, exportComments, event+field, state, literal, and negative schema mismatch.
    const { snapshot: actSnap, digests: aD } = buildSnapshot([{
      id: 'Panel', adapterDigest: opaqueDigest('adapter:Panel'), status: 'admissible-with-actions', reason: 'Actions test',
      propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', maxLength: 64 } }, required: ['title'] },
      signals: [
        { name: 'open', bind: 'open', schema: { type: 'boolean' } },
        { name: 'note', bind: 'note', schema: { type: 'string', maxLength: 64 } },
        { name: 'copy', bind: 'copy', schema: { type: 'string', maxLength: 64 } },
      ],
      events: [
        { name: 'flip', payloadSchema: { type: 'null' }, actions: [{ action: 'toggle', state: 'open' }] },
        {
          name: 'submit',
          payloadSchema: {
            type: 'object', additionalProperties: false,
            properties: { text: { type: 'string', maxLength: 64 }, opt: { type: 'string', maxLength: 64 } },
            required: ['text'],
          },
          actions: [{ action: 'set', state: 'note' }, { action: 'set', state: 'copy' }],
        },
        { name: 'jump', payloadSchema: { type: 'null' }, actions: [{ action: 'navigateAnchor' }] },
        { name: 'export', payloadSchema: { type: 'null' }, actions: [{ action: 'exportComments', format: 'yaml' }] },
      ],
    }]);

    expect(validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'panel-1', component: 'Panel', contractDigest: aD.Panel,
        props: {
          values: { title: 'P' },
          state: { open: false, note: 'a', copy: 'b' },
          on: {
            flip: { action: 'toggle', state: 'open' },
            submit: { action: 'set', state: 'note', value: { from: 'event', field: 'text' } },
            jump: { action: 'navigateAnchor', anchor: 'panel-1' },
            export: { action: 'exportComments', format: 'yaml' },
          },
        },
      },
    ], actSnap), { contractSnapshot: actSnap }).ok).toBe(true);

    // Optional event field, literal type mismatch, unknown anchor, unpermitted export format, state schema mismatch.
    const badSources = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'panel-2', component: 'Panel', contractDigest: aD.Panel,
        props: {
          values: { title: 'P' },
          state: { open: false, note: 'a', copy: 'b' },
          on: {
            submit: { action: 'set', state: 'note', value: { from: 'event', field: 'opt' } },
            jump: { action: 'navigateAnchor', anchor: 'missing-anchor' },
            export: { action: 'exportComments', format: 'json' },
          },
        },
      },
    ], actSnap), { contractSnapshot: actSnap });
    expect(badSources.ok).toBe(false);
    if (!badSources.ok) {
      expect(badSources.issues).toContainEqual(expect.objectContaining({ code: 'ACTION_VALUE_SOURCE_INVALID', path: '$.sections[0].props.on.submit.value' }));
      expect(badSources.issues).toContainEqual(expect.objectContaining({ code: 'ACTION_TARGET_UNKNOWN', path: '$.sections[0].props.on.jump.anchor' }));
      expect(badSources.issues).toContainEqual(expect.objectContaining({ code: 'ACTION_NOT_PERMITTED', path: '$.sections[0].props.on.export' }));
    }

    const badLiteral = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'panel-3', component: 'Panel', contractDigest: aD.Panel,
        props: {
          values: { title: 'P' },
          state: { open: false, note: 'a', copy: 'b' },
          on: { submit: { action: 'set', state: 'note', value: { from: 'literal', value: 42 } } },
        },
      },
    ], actSnap), { contractSnapshot: actSnap });
    expect(badLiteral.ok).toBe(false);
    if (!badLiteral.ok) expect(badLiteral.issues).toContainEqual(expect.objectContaining({ code: 'ACTION_VALUE_SOURCE_INVALID', path: '$.sections[0].props.on.submit.value.value' }));

    const badStateCopy = validateDecisionDossierDocument(dossier([
      {
        kind: 'component', id: 'panel-4', component: 'Panel', contractDigest: aD.Panel,
        props: {
          values: { title: 'P' },
          state: { open: false, note: 'a', copy: 'b' },
          on: { submit: { action: 'set', state: 'note', value: { from: 'state', name: 'open' } } },
        },
      },
    ], actSnap), { contractSnapshot: actSnap });
    expect(badStateCopy.ok).toBe(false);
    if (!badStateCopy.ok) expect(badStateCopy.issues).toContainEqual(expect.objectContaining({ code: 'ACTION_VALUE_SOURCE_INVALID', path: '$.sections[0].props.on.submit.value' }));
    // Snapshot admission rejects toggle permission on non-boolean signal.
    const { snapshot: badToggleSnap, digests: btD } = buildSnapshot([{
      id: 'BadToggle', adapterDigest: opaqueDigest('adapter:BadToggle'), status: 'admissible-with-actions', reason: 'Non-bool toggle',
      propsSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
      signals: [{ name: 'count', bind: 'count', schema: { type: 'integer', minimum: 0, maximum: 5 } }],
      events: [{ name: 'flip', payloadSchema: { type: 'null' }, actions: [{ action: 'toggle', state: 'count' }] }],
    }]);
    const btRes = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'bt-1', component: 'BadToggle', contractDigest: btD.BadToggle, props: { values: {}, state: { count: 0 } } },
    ], badToggleSnap), { contractSnapshot: badToggleSnap });
    expect(btRes.ok).toBe(false);
    if (!btRes.ok) expect(btRes.issues[0]?.code).toBe('COMPONENT_SCHEMA_INVALID');
  });

  it('uses positive category validation (code props, remote URIs, inert literal text) instead of UNSAFE blacklist (Blocker 2)', () => {
    // Executable values and code-like property names refused.
    const fnRes = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'u1', component: 'Tag', contractDigest: D.Tag, props: { values: { label: () => 'nope' } } },
    ]), { contractSnapshot: dsSnapshot });
    expect(fnRes.ok).toBe(false);
    if (!fnRes.ok) expect(fnRes.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_CODE_PROP_FORBIDDEN', path: '$.sections[0].props.values.label' }));

    for (const key of ['onClick', 'dangerouslySetInnerHTML', 'innerHTML', 'outerHTML', 'render', 'ref', 'html', 'style', 'children']) {
      const res = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: `code-${key}`, component: 'Tag', contractDigest: D.Tag, props: { values: { label: 'Ok', [key]: 'x' } } },
      ]), { contractSnapshot: dsSnapshot });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_CODE_PROP_FORBIDDEN', path: `$.sections[0].props.values.${key}` }));
    }

    // All remote URL / URI schemes (including previously missed schemes and control-char obfuscation) refused.
    for (const remote of [
      'https://remote.example/pic.png',
      'http://remote.example/x',
      '//cdn.example/pic.png',
      'javascript:alert(1)',
      'java\tscript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/javascript,alert(1)',
      'data:image/svg+xml,<svg/>',
      'file:///etc/passwd',
      'blob:https://example.com/1',
      'ws://evil.example/socket',
    ]) {
      const res = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: 'u-url', component: 'Tag', contractDigest: D.Tag, props: { values: { label: remote } } },
      ]), { contractSnapshot: dsSnapshot });
      expect(res.ok, `should refuse remote URI ${JSON.stringify(remote)}`).toBe(false);
      if (!res.ok) expect(res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_REMOTE_RESOURCE_FORBIDDEN', path: '$.sections[0].props.values.label' }));
    }

    // Literal text is inert and NOT heuristically rejected when within closed StringSchema.
    for (const literal of ['a < b && c > d', '<b>inert text</b>', '{{literal}}', '.card { margin: 0 }']) {
      const res = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: 'u-lit', component: 'Tag', contractDigest: D.Tag, props: { values: { label: literal } } },
      ]), { contractSnapshot: dsSnapshot });
      expect(res.ok, `inert literal text ${JSON.stringify(literal)} should be accepted`).toBe(true);
    }
  });

  it('requires a verified local asset inventory and never falls back to document sources (Blocker 3) and requires assetId in asset schemas (Major 6)', () => {
    // Document sources MUST NOT authorize local assets when assetInventory is absent.
    const spoofedSources = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti-src', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'summary-image' } } } },
    ], dsSnapshot, {
      sources: [{ id: 'summary-image', title: 'Spoof', kind: 'file', locator: 'a.png', sha256: 'a'.repeat(64), mediaType: 'image/png' }],
    }), { contractSnapshot: dsSnapshot });
    expect(spoofedSources.ok).toBe(false);
    if (!spoofedSources.ok) {
      expect(spoofedSources.issues).toContainEqual(expect.objectContaining({
        code: 'COMPONENT_ASSET_UNKNOWN',
        path: '$.sections[0].props.values.image.assetId',
      }));
    }

    const unknownAsset = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti-miss', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'unknown-asset' } } } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: demoAssets });
    expect(unknownAsset.ok).toBe(false);
    if (!unknownAsset.ok) expect(unknownAsset.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_ASSET_UNKNOWN', path: '$.sections[0].props.values.image.assetId' }));

    const badMime = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti-mime', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: 'bad-svg' } } } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: { 'bad-svg': { mediaType: 'image/svg+xml' } } });
    expect(badMime.ok).toBe(false);
    if (!badMime.ok) expect(badMime.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_ASSET_MEDIA_TYPE', path: '$.sections[0].props.values.image.assetId' }));

    // Major 6: assetProp schema without assetId in required (direct or in one union branch) rejected at admission.
    for (const badImgSchema of [
      { type: 'object', additionalProperties: false, properties: { assetId: { type: 'string', maxLength: 128 } }, required: [] },
      {
        oneOf: [
          { type: 'object', additionalProperties: false, properties: { kind: { const: 'a' }, assetId: { type: 'string', maxLength: 128 } }, required: ['kind', 'assetId'] },
          { type: 'object', additionalProperties: false, properties: { kind: { const: 'b' }, assetId: { type: 'string', maxLength: 128 } }, required: ['kind'] },
        ],
      },
    ]) {
      const { snapshot: optAssetSnap, digests: oaD } = buildSnapshot([{
        id: 'BadTile', adapterDigest: opaqueDigest('adapter:BadTile'), status: 'admissible', reason: 'Missing required assetId',
        propsSchema: { type: 'object', additionalProperties: false, properties: { image: badImgSchema }, required: [] },
        assetProps: [{ path: '/props/values/image', mediaTypes: ['image/png'] }],
      }]);
      const optAssetRes = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: 'bt1', component: 'BadTile', contractDigest: oaD.BadTile, props: { values: {} } },
      ], optAssetSnap), { contractSnapshot: optAssetSnap });
      expect(optAssetRes.ok).toBe(false);
      if (!optAssetRes.ok) expect(optAssetRes.issues[0]?.code).toBe('COMPONENT_SCHEMA_INVALID');
    }

    // Path-traversal assetId rejected even if present as raw key in inventory.
    const traversalAsset = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ti-trav', component: 'Tile', contractDigest: D.Tile, props: { values: { title: 'T', image: { assetId: '../secret.png' } } } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: { '../secret.png': { mediaType: 'image/png' } } });
    expect(traversalAsset.ok).toBe(false);
    if (!traversalAsset.ok) expect(traversalAsset.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_ASSET_UNKNOWN', path: '$.sections[0].props.values.image.assetId' }));
  });

  it('recursively refuses __proto__, constructor, and prototype in schemas and data (Blocker 4)', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const rawSchema = JSON.parse(`{"type":"object","additionalProperties":false,"properties":{"${key}":{"type":"string","maxLength":16}},"required":[]}`);
      const { snapshot: pSnap, digests: pD } = buildSnapshot([{
        id: 'ProtoComp', adapterDigest: opaqueDigest('adapter:Proto'), status: 'admissible', reason: 'Proto test',
        propsSchema: rawSchema,
      }]);
      const sRes = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: 'pc1', component: 'ProtoComp', contractDigest: pD.ProtoComp, props: { values: {} } },
      ], pSnap), { contractSnapshot: pSnap });
      expect(sRes.ok, `schema declaring ${key} must be refused`).toBe(false);
      if (!sRes.ok) expect(sRes.issues[0]?.code).toBe('COMPONENT_SCHEMA_INVALID');

      const badValues = JSON.parse(`{"label":"Ok","${key}":"polluted"}`);
      const dRes = validateDecisionDossierDocument(dossier([
        { kind: 'component', id: 'pv1', component: 'Tag', contractDigest: D.Tag, props: { values: badValues } },
      ]), { contractSnapshot: dsSnapshot });
      expect(dRes.ok, `data carrying ${key} must be refused`).toBe(false);
      if (!dRes.ok) expect(dRes.issues).toContainEqual(expect.objectContaining({ path: `$.sections[0].props.values.${key}` }));
    }

    // Nested prototype key inside Tile.image.
    const nestedProto = JSON.parse('{"title":"T","image":{"assetId":"summary-image","__proto__":{"polluted":true}}}');
    const nRes = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'pn1', component: 'Tile', contractDigest: D.Tile, props: { values: nestedProto } },
    ]), { contractSnapshot: dsSnapshot, assetInventory: demoAssets });
    expect(nRes.ok).toBe(false);
    if (!nRes.ok) expect(nRes.issues).toContainEqual(expect.objectContaining({ path: '$.sections[0].props.values.image.__proto__' }));
  });

  it('executes relational checks (unique, rowWidth, member, sameLength, index) from the approved snapshot (Major 5)', () => {
    // unique: duplicate columns.
    const dupCols = validateDecisionDossierDocument(dossier([{
      kind: 'component', id: 'dt-dup', component: 'DataTable', contractDigest: D.DataTable,
      props: {
        values: { columns: ['Option', 'Option'], rows: [['A', 'B']] },
        state: { query: '', sortOrder: { column: 'Option', direction: 'asc' } },
      },
    }]), { contractSnapshot: dsSnapshot });
    expect(dupCols.ok).toBe(false);
    if (!dupCols.ok) expect(dupCols.issues).toContainEqual(expect.objectContaining({ code: 'CHECK_FAILED' }));

    // rowWidth: row length != columns length.
    const badWidth = validateDecisionDossierDocument(dossier([{
      kind: 'component', id: 'dt-w', component: 'DataTable', contractDigest: D.DataTable,
      props: {
        values: { columns: ['Option', 'Cost'], rows: [['A']] },
        state: { query: '', sortOrder: { column: 'Option', direction: 'asc' } },
      },
    }]), { contractSnapshot: dsSnapshot });
    expect(badWidth.ok).toBe(false);
    if (!badWidth.ok) expect(badWidth.issues).toContainEqual(expect.objectContaining({ code: 'CHECK_FAILED' }));

    // member: sortOrder.column not in columns.
    const badMember = validateDecisionDossierDocument(dossier([{
      kind: 'component', id: 'dt-m', component: 'DataTable', contractDigest: D.DataTable,
      props: {
        values: { columns: ['Option', 'Cost'], rows: [['A', '1']] },
        state: { query: '', sortOrder: { column: 'Missing', direction: 'asc' } },
      },
    }]), { contractSnapshot: dsSnapshot });
    expect(badMember.ok).toBe(false);
    if (!badMember.ok) expect(badMember.issues).toContainEqual(expect.objectContaining({ code: 'CHECK_FAILED' }));

    // sameLength and index on Tabs.
    const badTabsLen = validateDecisionDossierDocument(dossier([{
      kind: 'component', id: 'tb-len', component: 'Tabs', contractDigest: D.Tabs,
      props: { values: { labels: ['A', 'B'] }, state: { active: 0 } },
      slots: { panels: [{ kind: 'component', id: 'c-1', component: 'Card', contractDigest: D.Card, props: { values: { title: 'C1' } } }] },
    }]), { contractSnapshot: dsSnapshot });
    expect(badTabsLen.ok).toBe(false);
    if (!badTabsLen.ok) expect(badTabsLen.issues).toContainEqual(expect.objectContaining({ code: 'CHECK_FAILED' }));

    const badTabsIdx = validateDecisionDossierDocument(dossier([{
      kind: 'component', id: 'tb-idx', component: 'Tabs', contractDigest: D.Tabs,
      props: { values: { labels: ['A', 'B'] }, state: { active: 2 } },
      slots: {
        panels: [
          { kind: 'component', id: 'c-1', component: 'Card', contractDigest: D.Card, props: { values: { title: 'C1' } } },
          { kind: 'component', id: 'c-2', component: 'Card', contractDigest: D.Card, props: { values: { title: 'C2' } } },
        ],
      },
    }]), { contractSnapshot: dsSnapshot });
    expect(badTabsIdx.ok).toBe(false);
    if (!badTabsIdx.ok) expect(badTabsIdx.issues).toContainEqual(expect.objectContaining({ code: 'CHECK_FAILED' }));

    // Absent optional property targeted by check -> CHECK_VALUE_ABSENT.
    const { snapshot: optCkSnap, digests: ocD } = buildSnapshot([{
      id: 'OptList', adapterDigest: opaqueDigest('adapter:OptList'), status: 'admissible', reason: 'Optional array check',
      propsSchema: {
        type: 'object', additionalProperties: false,
        properties: { items: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 16 } } },
        required: [],
      },
      checks: [{ kind: 'unique', path: '/props/values/items' }],
    }]);
    const absentCk = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'ol-1', component: 'OptList', contractDigest: ocD.OptList, props: { values: {} } },
    ], optCkSnap), { contractSnapshot: optCkSnap });
    expect(absentCk.ok).toBe(false);
    if (!absentCk.ok) expect(absentCk.issues).toContainEqual(expect.objectContaining({ code: 'CHECK_VALUE_ABSENT' }));

    // Invalid check pointer rejected at snapshot admission with INVALID_CHECK_PATH.
    const { snapshot: badCkSnap, digests: bcD } = buildSnapshot([{
      id: 'BadCheck', adapterDigest: opaqueDigest('adapter:BadCheck'), status: 'admissible', reason: 'Bad check pointer',
      propsSchema: { type: 'object', additionalProperties: false, properties: { title: { type: 'string', maxLength: 16 } }, required: ['title'] },
      checks: [{ kind: 'unique', path: '/props/values/title' }],
    }]);
    const badCkRes = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'bc-1', component: 'BadCheck', contractDigest: bcD.BadCheck, props: { values: { title: 'Hi' } } },
    ], badCkSnap), { contractSnapshot: badCkSnap });
    expect(badCkRes.ok).toBe(false);
    if (!badCkRes.ok) expect(badCkRes.issues[0]?.code).toBe('INVALID_CHECK_PATH');
  });

  it('escapes non-simple keys with bracket notation in JSON-path diagnostics (Major 7) and preserves deterministic order', () => {
    const { snapshot: keySnap, digests: kD } = buildSnapshot([{
      id: 'Fancy', adapterDigest: opaqueDigest('adapter:Fancy'), status: 'admissible', reason: 'Non-simple keys',
      propsSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          'a.b': { type: 'string', maxLength: 16 },
          'hero.img': { type: 'object', additionalProperties: false, properties: { assetId: { type: 'string', maxLength: 64 } }, required: ['assetId'] },
        },
        required: ['a.b'],
      },
      assetProps: [{ path: '/props/values/hero.img', mediaTypes: ['image/png'] }],
    }]);
    const res = validateDecisionDossierDocument(dossier([
      { kind: 'component', id: 'f1', component: 'Fancy', contractDigest: kD.Fancy, props: { values: { 'x[0]': 1, 'hero.img': { assetId: 'missing' } } } },
    ], keySnap), { contractSnapshot: keySnap, assetInventory: demoAssets });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values["x[0]"]' }));
      expect(res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_PROP_INVALID', path: '$.sections[0].props.values["a.b"]' }));
      expect(res.issues).toContainEqual(expect.objectContaining({ code: 'COMPONENT_ASSET_UNKNOWN', path: '$.sections[0].props.values["hero.img"].assetId' }));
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
