import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FOCUS_DOSSIER_COMPONENTS_CONTRACT,
  FOCUS_DOSSIER_CONTRACT,
  FOCUS_MAX_MANIFEST_BYTES,
  buildFocusArtifactManifest,
  canonicalJsonBytes,
  canonicalJsonString,
  checkFocusArtifact,
  checkStandaloneArtifact,
  digestBytes,
  extractDocumentComponents,
  validateFocusArtifactManifest,
} from '../src/artifact/index.js';
import { verifyContractSnapshot } from '../src/contract-snapshot/index.js';
import {
  COMPONENT_BUDGETS,
  validateDecisionDossierDocument,
} from '../src/validation/index.js';

const enc = (text: string) => new TextEncoder().encode(text);
const toBytes = (v: unknown) => enc(JSON.stringify(v));
const jcsDigest = (v: unknown) => digestBytes(canonicalJsonBytes(v));
const opaqueDigest = (tag: string) => `sha256:${createHash('sha256').update(tag).digest('hex')}`;

// Generate fixtures dynamically — never freeze digests.
function buildSnapshot(defs: Record<string, unknown>[]) {
  const contracts = defs.map((def) => ({ ...def, contractDigest: jcsDigest(def) }));
  const body = {
    format: 'ds-contract-snapshot/v1',
    id: 'sentropic.focus.preact',
    version: '1.0.0',
    runtimeDigest: opaqueDigest('runtime:focus-preact'),
    contracts,
  };
  const snapshotDigest = jcsDigest(body);
  const ref = { id: body.id, version: body.version, digest: snapshotDigest };
  const digests = Object.fromEntries(contracts.map((c) => [c.id as string, c.contractDigest]));
  return {
    snapshot: { ...body, snapshotDigest },
    ref,
    policy: { approvedSnapshots: [ref] },
    digests: { snapshot: snapshotDigest, ...digests } as Record<string, string>,
  };
}

function fiveComponentDefs(): Record<string, unknown>[] {
  return [
    {
      id: 'Card',
      adapterDigest: opaqueDigest('adapter:Card'),
      status: 'admissible',
      reason: 'Declarative container',
      propsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 160 },
          subtitle: { type: 'string', maxLength: 240 },
          meta: {
            type: 'object',
            additionalProperties: false,
            properties: {
              a: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  b: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      c: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          d: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              e: {
                                type: 'object',
                                additionalProperties: false,
                                properties: {
                                  f: {
                                    type: 'object',
                                    additionalProperties: false,
                                    properties: {
                                      g: {
                                        type: 'object',
                                        additionalProperties: false,
                                        properties: {
                                          leaf: { type: 'string', maxLength: 32 },
                                        },
                                        required: ['leaf'],
                                      },
                                    },
                                    required: ['g'],
                                  },
                                },
                                required: ['f'],
                              },
                            },
                            required: ['e'],
                          },
                        },
                        required: ['d'],
                      },
                    },
                    required: ['c'],
                  },
                },
                required: ['b'],
              },
            },
            required: ['a'],
          },
        },
        required: ['title'],
      },
      slots: [{ name: 'body', min: 0, max: 16, children: ['Card', 'DataTable', 'Tabs', 'Tag', 'Tile'], text: true }],
    },
    {
      id: 'DataTable',
      adapterDigest: opaqueDigest('adapter:DataTable'),
      status: 'admissible-with-actions',
      reason: 'Local sort and filter',
      propsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          columns: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 } },
          rows: {
            type: 'array',
            maxItems: 1000,
            items: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 1024 } },
          },
        },
        required: ['columns', 'rows'],
      },
      signals: [
        { name: 'query', bind: 'filter', schema: { type: 'string', maxLength: 256 } },
        {
          name: 'sortOrder',
          bind: 'sort',
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              column: { type: 'string', minLength: 1, maxLength: 64 },
              direction: { enum: ['asc', 'desc'] },
            },
            required: ['column', 'direction'],
          },
        },
      ],
      events: [
        { name: 'filter', payloadSchema: { type: 'string', maxLength: 256 }, actions: [{ action: 'filter', state: 'query' }] },
        {
          name: 'sort',
          payloadSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              column: { type: 'string', minLength: 1, maxLength: 64 },
              direction: { enum: ['asc', 'desc'] },
            },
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
      id: 'Tabs',
      adapterDigest: opaqueDigest('adapter:Tabs'),
      status: 'admissible-with-actions',
      reason: 'Local active-tab Signal',
      propsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          labels: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 80 } },
        },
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
      id: 'Tag',
      adapterDigest: opaqueDigest('adapter:Tag'),
      status: 'admissible',
      reason: 'Declarative label',
      propsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          label: { type: 'string', minLength: 1, maxLength: 80 },
          tone: { enum: ['error', 'info', 'neutral', 'success', 'warning'] },
          size: { enum: ['md', 'sm'] },
        },
        required: ['label'],
      },
    },
    {
      id: 'Tile',
      adapterDigest: opaqueDigest('adapter:Tile'),
      status: 'admissible',
      reason: 'Declarative content and local asset',
      propsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 160 },
          description: { type: 'string', maxLength: 512 },
          variant: { enum: ['selectable', 'static'] },
          image: {
            type: 'object',
            additionalProperties: false,
            properties: { assetId: { type: 'string', maxLength: 128 } },
            required: ['assetId'],
          },
        },
        required: ['title'],
      },
      assetProps: [{ path: '/props/values/image', mediaTypes: ['image/png', 'image/webp'] }],
    },
  ];
}

const { snapshot, ref: snapRef, policy, digests: D } = buildSnapshot(fiveComponentDefs());

const dsInventory = {
  format: 'focus-asset-inventory/v1' as const,
  assets: [
    { id: 'summary-image', mediaType: 'image/png', file: 'summary-image.png', digest: opaqueDigest('asset:summary-image') },
    { id: 'diagram-svg', mediaType: 'image/svg+xml', file: 'diagram.svg', digest: opaqueDigest('asset:diagram-svg') },
  ],
};

function demoSections() {
  return [
    {
      kind: 'component',
      id: 'card-decision',
      component: 'Card',
      contractDigest: D.Card,
      props: { values: { title: 'Decision requested', subtitle: 'Fictitious options' } },
      slots: {
        body: [
          'Fictitious overview text for the demonstration dossier.',
          {
            kind: 'component',
            id: 'tag-risk',
            component: 'ui://sentropic/components/Tag',
            contractDigest: D.Tag,
            props: { values: { label: 'Moderate risk', tone: 'warning', size: 'md' } },
          },
          {
            kind: 'component',
            id: 'tag-status',
            component: 'Tag',
            contractDigest: D.Tag,
            props: { values: { label: 'Ready', tone: 'success', size: 'sm' } },
          },
        ],
      },
    },
    {
      kind: 'component',
      id: 'tile-coverage',
      component: 'Tile',
      contractDigest: D.Tile,
      props: {
        values: {
          title: 'Contract coverage',
          description: 'Five F1 contracts',
          variant: 'static',
          image: { assetId: 'summary-image' },
        },
      },
    },
    {
      kind: 'component',
      id: 'datatable-options',
      component: 'DataTable',
      contractDigest: D.DataTable,
      caption: 'Option comparison',
      props: {
        values: {
          columns: ['Option', 'Cost', 'Risk'],
          rows: [
            ['Standalone', 'Low', 'Low'],
            ['Hosted', 'High', 'High'],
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
      kind: 'component',
      id: 'tabs-evidence',
      component: 'Tabs',
      contractDigest: D.Tabs,
      accessibleName: 'Evidence panels',
      props: {
        values: { labels: ['Compliance', 'Performance'] },
        state: { active: 0 },
        on: { 'tab-change': { action: 'set', state: 'active', value: { from: 'event' } } },
      },
      slots: {
        panels: [
          {
            kind: 'component',
            id: 'card-compliance',
            component: 'Card',
            contractDigest: D.Card,
            props: { values: { title: 'Compliance' } },
            slots: { body: ['Offline verification.'] },
          },
          {
            kind: 'component',
            id: 'card-performance',
            component: 'Card',
            contractDigest: D.Card,
            props: { values: { title: 'Performance' } },
            slots: { body: ['Sizes reported, never capped.'] },
          },
        ],
      },
    },
  ];
}

function makeDossier(sections: unknown[], extra: Record<string, unknown> = {}) {
  return {
    ref: 'dossier:fictitious-h6-h7',
    subject: 'fictitious-h6-h7',
    title: 'Fictitious H6/H7 dossier',
    hash: 'h6h7',
    cursor: 'c1',
    schemaVersion: 2.1,
    contractSnapshot: snapRef,
    sections,
    interactions: [],
    provenance: { source: 'example:fictitious', readAt: '2026-01-01T00:00:00Z' },
    amendmentTrace: [],
    sources: [],
    citations: [],
    evidenceGroups: [],
    annexes: [],
    ...extra,
  };
}

const sampleManifestBase = () => ({
  renderer: { name: '@sentropic/h2a-focus-kit', version: '1.0.0', entry: 'renderer.html', digest: opaqueDigest('renderer'), files: [], capabilities: [] },
  validator: { name: '@sentropic/focus', version: '0.6.1', digest: opaqueDigest('validator') },
  generator: { name: '@sentropic/h2a', version: '0.98.12' },
  createdAt: '2026-01-01T00:00:00Z',
});

describe('F1-H7: exact versioned manifest projection, 1 MiB UTF-8 cap, and standalone check', () => {
  it('emits versioned focus-dossier/1.1 manifest with exact deduplicated sorted component projection for dossier.demo.json', () => {
    const doc = makeDossier(demoSections());
    const checked = checkFocusArtifact(doc, { contractSnapshot: snapshot, assetInventory: dsInventory, skipReadability: true });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const expectedComponents = [
      { id: 'Card', contractDigest: D.Card },
      { id: 'DataTable', contractDigest: D.DataTable },
      { id: 'Tabs', contractDigest: D.Tabs },
      { id: 'Tag', contractDigest: D.Tag },
      { id: 'Tile', contractDigest: D.Tile },
    ];
    expect(extractDocumentComponents(checked.document)).toEqual(expectedComponents);

    const manifest = buildFocusArtifactManifest({ document: checked.document, ...sampleManifestBase() });
    expect(manifest.contract).toBe(FOCUS_DOSSIER_COMPONENTS_CONTRACT);
    expect(manifest.contractSnapshot).toEqual(snapRef);
    expect(manifest.components).toEqual(expectedComponents);
    expect(validateFocusArtifactManifest(manifest, { document: checked.document }).ok).toBe(true);
    expect(verifyContractSnapshot(
      toBytes(snapshot),
      toBytes(doc),
      toBytes({ contractSnapshot: snapRef, components: expectedComponents }),
      policy,
    )).toEqual(snapRef);
  });

  it('refuses all cross-check manifest mutations: DataTable with Tabs digest, components: [], duplicate pair, extra unused pair, unknown field', () => {
    const doc = makeDossier(demoSections());
    const checked = checkFocusArtifact(doc, { contractSnapshot: snapshot, assetInventory: dsInventory, skipReadability: true });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const validManifest = buildFocusArtifactManifest({ document: checked.document, ...sampleManifestBase() });
    const exactPairs = validManifest.components!;

    // 1. DataTable carrying Tabs digest
    const swappedDigest = exactPairs.map((c) => (c.id === 'DataTable' ? { id: 'DataTable', contractDigest: D.Tabs } : c));
    expect(validateFocusArtifactManifest({ ...validManifest, components: swappedDigest }, { document: checked.document }).ok).toBe(false);
    expect(() => verifyContractSnapshot(
      toBytes(snapshot),
      toBytes(doc),
      toBytes({ contractSnapshot: snapRef, components: swappedDigest }),
      policy,
    )).toThrow('MANIFEST_DIGEST_MISMATCH');

    // 2. components: [] (omission of recursively used components)
    expect(validateFocusArtifactManifest({ ...validManifest, components: [] }, { document: checked.document }).ok).toBe(false);
    expect(() => verifyContractSnapshot(
      toBytes(snapshot),
      toBytes(doc),
      toBytes({ contractSnapshot: snapRef, components: [] }),
      policy,
    )).toThrow('MANIFEST_COMPONENT_MISSING');

    // 3. Duplicate pair
    const duplicated = [exactPairs[0]!, exactPairs[0]!, ...exactPairs.slice(1)];
    expect(validateFocusArtifactManifest({ ...validManifest, components: duplicated }, { document: checked.document }).ok).toBe(false);
    expect(() => verifyContractSnapshot(
      toBytes(snapshot),
      toBytes(doc),
      toBytes({ contractSnapshot: snapRef, components: duplicated }),
      policy,
    )).toThrow();

    // 4. Extra unused pair (document uses only Card, manifest also lists Tile)
    const cardOnlyDoc = makeDossier([
      { kind: 'component', id: 'only-card', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Only' } } },
    ]);
    const cardChecked = checkFocusArtifact(cardOnlyDoc, { contractSnapshot: snapshot, skipReadability: true });
    expect(cardChecked.ok).toBe(true);
    if (!cardChecked.ok) return;
    const cardManifest = buildFocusArtifactManifest({ document: cardChecked.document, ...sampleManifestBase() });
    const extraPairs = [{ id: 'Card', contractDigest: D.Card }, { id: 'Tile', contractDigest: D.Tile }];
    expect(validateFocusArtifactManifest({ ...cardManifest, components: extraPairs }, { document: cardChecked.document }).ok).toBe(false);
    expect(() => verifyContractSnapshot(
      toBytes(snapshot),
      toBytes(cardOnlyDoc),
      toBytes({ contractSnapshot: snapRef, components: extraPairs }),
      policy,
    )).toThrow('MANIFEST_COMPONENT_EXTRA');

    // 5. Unknown field on manifest and on component entry, and v1 manifest carrying component fields
    expect(validateFocusArtifactManifest({ ...validManifest, extraField: true }, { document: checked.document }).ok).toBe(false);
    expect(validateFocusArtifactManifest(
      { ...validManifest, components: exactPairs.map((c, i) => (i === 0 ? { ...c, extra: 1 } : c)) },
      { document: checked.document },
    ).ok).toBe(false);
    expect(validateFocusArtifactManifest({ ...validManifest, contract: FOCUS_DOSSIER_CONTRACT }, { document: checked.document }).ok).toBe(false);
    expect(() => verifyContractSnapshot(
      toBytes(snapshot),
      toBytes(doc),
      toBytes({ contractSnapshot: snapRef, components: exactPairs, extra: true }),
      policy,
    )).toThrow('MANIFEST_RECORD_INVALID');
  });

  it('measures manifest on SERIALISED UTF-8 bytes: accepts 1 048 576 bytes and refuses 1 048 577 bytes', () => {
    expect(FOCUS_MAX_MANIFEST_BYTES).toBe(1_048_576);
    const doc = makeDossier(demoSections());
    const checked = checkFocusArtifact(doc, { contractSnapshot: snapshot, assetInventory: dsInventory, skipReadability: true });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const hostManifest = buildFocusArtifactManifest({ document: checked.document, ...sampleManifestBase() });
    const baseHost = canonicalJsonString(hostManifest);
    const exactHost = enc(baseHost + ' '.repeat(1_048_576 - enc(baseHost).byteLength));
    const overHost = enc(baseHost + ' '.repeat(1_048_577 - enc(baseHost).byteLength));
    expect(exactHost.byteLength).toBe(1_048_576);
    expect(overHost.byteLength).toBe(1_048_577);
    expect(validateFocusArtifactManifest(exactHost, { document: checked.document }).ok).toBe(true);
    const hostOverRes = validateFocusArtifactManifest(overHost, { document: checked.document });
    expect(hostOverRes.ok).toBe(false);
    if (!hostOverRes.ok) expect(hostOverRes.issues.some((i) => i.code === 'MANIFEST_SIZE_EXCEEDED')).toBe(true);

    const compManifestStr = JSON.stringify({ contractSnapshot: snapRef, components: hostManifest.components });
    const exactComp = enc(compManifestStr + ' '.repeat(1_048_576 - enc(compManifestStr).byteLength));
    const overComp = enc(compManifestStr + ' '.repeat(1_048_577 - enc(compManifestStr).byteLength));
    expect(verifyContractSnapshot(toBytes(snapshot), toBytes(doc), exactComp, policy)).toEqual(snapRef);
    expect(() => verifyContractSnapshot(toBytes(snapshot), toBytes(doc), overComp, policy)).toThrow('JSON_BYTE_LIMIT');
  });

  it('checks standalone HTML artifact offline closure and reports size without capping large artifacts (OD2)', () => {
    const hugeBody = '<p>' + 'mot '.repeat(400_000) + '</p>'; // > 1.6 MB HTML
    const standalone = [
      '<!doctype html><html lang="fr"><head><meta charset="utf-8">',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">',
      '<title>Large standalone</title><style>.box{color:#111;background-image:url("data:image/svg+xml,%3Csvg/%3E")}</style></head>',
      `<body><main><img src="data:image/png;base64,AA">${hugeBody}</main><script>const x = 1;</script></body></html>`,
    ].join('');

    const okRes = checkStandaloneArtifact(standalone);
    expect(okRes.ok).toBe(true);
    expect(okRes.bytes).toBeGreaterThan(1_500_000);
    expect(okRes.bytes).toBe(enc(standalone).byteLength);

    // Also accepts whitespace around = and url( for inline data: URLs
    expect(checkStandaloneArtifact(standalone.replace('src="data:', 'src = "data:').replace('url("data:', 'url( "data:')).ok).toBe(true);

    // Refuses external network / script / stylesheet / compiler / missing offline CSP
    for (const badHtml of [
      '<!doctype html><html><head><title>No CSP</title></head><body>ok</body></html>',
      standalone.replace('</head>', '<link rel="stylesheet" href="https://example.invalid/a.css"></head>'),
      standalone.replace('</body>', '<script src="https://example.invalid/app.js"></script></body>'),
      standalone.replace('const x = 1;', 'fetch("https://example.invalid/api");'),
      standalone.replace('const x = 1;', 'new Function("return 1")();'),
      standalone.replace('const x = 1;', 'import("./compiler.js");'),
      standalone.replace('<style>', '<style>@import url("https://example.invalid/font.css");'),
      standalone.replace('url("data:image/svg+xml,%3Csvg/%3E")', 'url("https://example.invalid/bg.png")'),
      standalone.replace('src="data:image/png;base64,AA"', 'src="https://example.invalid/photo.png"'),
      standalone.replace('src="data:image/png;base64,AA"', 'src=https://example.invalid/photo.png'),
    ]) {
      expect(badHtml).not.toBe(standalone);
      const badRes = checkStandaloneArtifact(badHtml);
      expect(badRes.ok).toBe(false);
    }
  });
});

describe('F1-H6: local immutable asset inventory and pre-render document budgets', () => {
  it('resolves local immutable asset inventory (v1 envelope) and refuses unknown, wrong mediaType, remote, or traversal asset refs', () => {
    // dossier.demo.json with focus-asset-inventory/v1 passes
    const ok = validateDecisionDossierDocument(makeDossier(demoSections()), {
      contractSnapshot: snapshot,
      assetInventory: dsInventory,
    });
    expect(ok.ok).toBe(true);

    // Wrong mediaType (image/svg+xml not in [image/png, image/webp])
    const wrongMedia = makeDossier([
      {
        kind: 'component', id: 'tile-svg', component: 'Tile', contractDigest: D.Tile,
        props: { values: { title: 'Bad media', image: { assetId: 'diagram-svg' } } },
      },
    ]);
    const rMedia = validateDecisionDossierDocument(wrongMedia, { contractSnapshot: snapshot, assetInventory: dsInventory });
    expect(rMedia.ok).toBe(false);
    if (!rMedia.ok) expect(rMedia.issues.some((i) => i.code === 'COMPONENT_ASSET_MEDIA_TYPE')).toBe(true);

    // Unknown asset / traversal / remote URI / absent inventory
    for (const badId of ['missing-asset', '../summary-image', 'https://example.invalid/a.png']) {
      const badDoc = makeDossier([
        {
          kind: 'component', id: 'tile-bad', component: 'Tile', contractDigest: D.Tile,
          props: { values: { title: 'Bad', image: { assetId: badId } } },
        },
      ]);
      expect(validateDecisionDossierDocument(badDoc, { contractSnapshot: snapshot, assetInventory: dsInventory }).ok).toBe(false);
    }
    expect(validateDecisionDossierDocument(makeDossier(demoSections()), { contractSnapshot: snapshot }).ok).toBe(false);
  });

  it('enforces document budgets before rendering: props volume, props depth, data arrays, slot children, and slot text', () => {
    expect(COMPONENT_BUDGETS.maxPropsBytes).toBe(262_144);
    expect(COMPONENT_BUDGETS.maxSlotText).toBe(4_096);
    expect(COMPONENT_BUDGETS.maxSlotChildren).toBe(64);
    expect(COMPONENT_BUDGETS.maxDataItems).toBe(1_000);
    expect(COMPONENT_BUDGETS.maxPropsDepth).toBe(8);

    // 1. Slot text > 4096 scalars refused before rendering
    const overSlotText = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'card-text', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Text' } }, slots: { body: ['a'.repeat(4_097)] } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(overSlotText.ok).toBe(false);
    if (!overSlotText.ok) expect(overSlotText.issues.some((i) => i.code === 'LIMIT_SLOT_TEXT')).toBe(true);

    // 2. Props volume > 262 144 bytes refused before rendering
    const wideRows = Array.from({ length: 300 }, () => ['x'.repeat(950)]);
    const overPropsVol = validateDecisionDossierDocument(
      makeDossier([
        {
          kind: 'component', id: 'dt-huge', component: 'DataTable', contractDigest: D.DataTable,
          props: { values: { columns: ['Col'], rows: wideRows }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } } },
        },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(overPropsVol.ok).toBe(false);
    if (!overPropsVol.ok) expect(overPropsVol.issues.some((i) => i.code === 'LIMIT_PROPS_VOLUME')).toBe(true);

    // 3. Data array > 1000 items refused in preflight
    const tooManyRows = Array.from({ length: 1_001 }, () => ['a']);
    const overArray = validateDecisionDossierDocument(
      makeDossier([
        {
          kind: 'component', id: 'dt-arr', component: 'DataTable', contractDigest: D.DataTable,
          props: { values: { columns: ['Col'], rows: tooManyRows }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } } },
        },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(overArray.ok).toBe(false);
    if (!overArray.ok) expect(overArray.issues.some((i) => i.code === 'LIMIT_DATA_ITEMS')).toBe(true);

    // 4. Slot children > 64 refused in preflight
    const manyChildren = Array.from({ length: 65 }, () => 'x');
    const overSlotChildren = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'card-ch', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Many' } }, slots: { body: manyChildren } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(overSlotChildren.ok).toBe(false);
    if (!overSlotChildren.ok) expect(overSlotChildren.issues.some((i) => i.code === 'LIMIT_CHILDREN_PER_SLOT')).toBe(true);

    // 5. Props nesting depth > 8 refused in preflight
    const deepMeta = { a: { b: { c: { d: { e: { f: { g: { leaf: 'too-deep' } } } } } } } };
    const overPropsDepth = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'card-deep', component: 'Card', contractDigest: D.Card, props: { values: { title: 'Deep', meta: deepMeta } } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(overPropsDepth.ok).toBe(false);
    if (!overPropsDepth.ok) expect(overPropsDepth.issues.some((i) => i.code === 'LIMIT_DATA_DEPTH')).toBe(true);
  });

  it('refuses focus-dossier/1.1 manifest without v2.1 document + contractSnapshot and ignores any serializedBytes override', () => {
    const doc = makeDossier(demoSections());
    const checked = checkFocusArtifact(doc, { contractSnapshot: snapshot, assetInventory: dsInventory, skipReadability: true });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    const manifest11 = buildFocusArtifactManifest({ document: checked.document, ...sampleManifestBase() });
    // Finding 1: missing document, non-v2.1 document, or v2.1 without contractSnapshot must refuse
    expect(validateFocusArtifactManifest(manifest11).ok).toBe(false);
    expect(validateFocusArtifactManifest({ ...manifest11, components: [] }).ok).toBe(false);
    const v20Doc = { ...makeDossier([]), schemaVersion: 2 as const };
    delete (v20Doc as Record<string, unknown>).contractSnapshot;
    expect(validateFocusArtifactManifest(manifest11, { document: v20Doc as never }).ok).toBe(false);
    const v21NoSnap = makeDossier([]);
    delete (v21NoSnap as Record<string, unknown>).contractSnapshot;
    expect(validateFocusArtifactManifest(manifest11, { document: v21NoSnap as never }).ok).toBe(false);

    // Finding 3: serializedBytes override (0 or NaN) cannot bypass 1 MiB UTF-8 cap
    const hugeManifest = {
      ...manifest11,
      retiredRefs: Array.from({ length: 1200 }, (_, i) => `retired-${i}-${'x'.repeat(900)}`),
    };
    expect(canonicalJsonBytes(hugeManifest).byteLength).toBeGreaterThan(FOCUS_MAX_MANIFEST_BYTES);
    for (const override of [0, Number.NaN]) {
      const res = validateFocusArtifactManifest(hugeManifest, { document: checked.document, serializedBytes: override } as never);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issues.some((i) => i.code === 'MANIFEST_SIZE_EXCEEDED')).toBe(true);
    }
  });

  it('enforces form-action none, effective CSP placement in head, and complete HTML/SVG/CSS external resource scanning', () => {
    const cspMeta = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; base-uri \'none\'; form-action \'none\'">';
    const baseHtml = `<!doctype html><html lang="fr"><head><meta charset="utf-8">${cspMeta}<title>Offline</title></head><body><main>ok</main></body></html>`;

    // Positive rich offline HTML/SVG/CSS
    expect(checkStandaloneArtifact(baseHtml.replace(
      '<main>ok</main>',
      '<main><a href="#s1">Jump</a><video poster="data:image/png;base64,AA"><track src="data:text/vtt;base64,V0VCVlRU"></video>' +
      '<img src="data:image/png;base64,AA" srcset="data:image/png;base64,AA 1x, data:image/png;base64,BB 2x">' +
      '<svg><defs><g id="i"/></defs><use href="#i"/><image href="data:image/png;base64,AA"/></svg>' +
      '<div style="background-image:url(\'data:image/svg+xml,%3Csvg/%3E\')"></div></main>',
    )).ok).toBe(true);

    // Finding 2: form-action 'none' required + forms / formaction refused
    for (const badFormHtml of [
      baseHtml.replace("; form-action 'none'", ''),
      baseHtml.replace("form-action 'none'", "form-action 'self'"),
      baseHtml.replace("form-action 'none'", 'form-action https://example.invalid'),
      baseHtml.replace('<main>ok</main>', '<form action="https://example.invalid"><button>Go</button></form>'),
      baseHtml.replace('<main>ok</main>', '<form><input name="x"></form>'),
      baseHtml.replace('<main>ok</main>', '<button formaction="https://example.invalid">Go</button>'),
    ]) {
      expect(checkStandaloneArtifact(badFormHtml).ok).toBe(false);
    }

    // Finding 4: ineffective CSP placement + HTML/SVG/CSS external refs
    for (const badPlacement of [
      `<!doctype html><html><head><title>Body CSP</title></head><body>${cspMeta}<main>ok</main></body></html>`,
      `<!doctype html><html><head><!-- ${cspMeta} --><title>Comment CSP</title></head><body><main>ok</main></body></html>`,
      `<!doctype html><html><head><noscript>${cspMeta}</noscript><title>Noscript CSP</title></head><body><main>ok</main></body></html>`,
      `<!doctype html><html><head><template>${cspMeta}</template><title>Template CSP</title></head><body><main>ok</main></body></html>`,
      `<!doctype html><html><body><head>${cspMeta}</head><main>ok</main></body></html>`,
    ]) {
      expect(checkStandaloneArtifact(badPlacement).ok).toBe(false);
    }
    for (const badRef of [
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
      expect(checkStandaloneArtifact(baseHtml.replace('<main>ok</main>', badRef)).ok).toBe(false);
    }
  });

  it('accumulates props volume across the entire document and enforces depth/volume on props.state and props.on', () => {
    const makeRows = () => Array.from({ length: 190 }, () => ['x'.repeat(950)]);
    const cumulative = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'dt-a', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['Col'], rows: makeRows() }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } } } },
        { kind: 'component', id: 'dt-b', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['Col'], rows: makeRows() }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } } } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(cumulative.ok).toBe(false);
    if (!cumulative.ok) expect(cumulative.issues.some((i) => i.code === 'LIMIT_PROPS_VOLUME')).toBe(true);

    const deepState = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'dt-ds', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['Col'], rows: [['a']] }, state: { query: { a: { b: { c: { d: { e: { f: { g: { leaf: 'x' } } } } } } } }, sortOrder: { column: 'Col', direction: 'asc' } } } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(deepState.ok).toBe(false);
    if (!deepState.ok) expect(deepState.issues.some((i) => i.code === 'LIMIT_DATA_DEPTH')).toBe(true);

    const hugeState = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'dt-hs', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['Col'], rows: [['a']] }, state: { query: 'q'.repeat(270_000), sortOrder: { column: 'Col', direction: 'asc' } } } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(hugeState.ok).toBe(false);
    if (!hugeState.ok) expect(hugeState.issues.some((i) => i.code === 'LIMIT_PROPS_VOLUME')).toBe(true);

    const hugeOn = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'dt-ho', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['Col'], rows: [['a']] }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } }, on: { filter: { action: 'filter', state: 'query', value: { from: 'literal', value: 'z'.repeat(270_000) } } } } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(hugeOn.ok).toBe(false);
    if (!hugeOn.ok) expect(hugeOn.issues.some((i) => i.code === 'LIMIT_PROPS_VOLUME')).toBe(true);

    const deepOn = validateDecisionDossierDocument(
      makeDossier([
        { kind: 'component', id: 'dt-do', component: 'DataTable', contractDigest: D.DataTable, props: { values: { columns: ['Col'], rows: [['a']] }, state: { query: '', sortOrder: { column: 'Col', direction: 'asc' } }, on: { filter: { action: 'filter', state: 'query', value: { from: 'literal', value: { a: { b: { c: { d: { e: { f: 'x' } } } } } } } } } } },
      ]),
      { contractSnapshot: snapshot },
    );
    expect(deepOn.ok).toBe(false);
    if (!deepOn.ok) expect(deepOn.issues.some((i) => i.code === 'LIMIT_DATA_DEPTH')).toBe(true);
  });
});
