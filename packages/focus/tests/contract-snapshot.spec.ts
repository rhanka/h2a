import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalizeSnapshotJson, verifyContractSnapshot } from '../src/contract-snapshot/index.js';

const bytes = (text: string) => new TextEncoder().encode(text);
const json = (value: unknown) => bytes(JSON.stringify(value));
const hash = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');
const opaqueDigest = 'sha256:' + '0'.repeat(64);

const card = {
  adapterDigest: opaqueDigest,
  id: 'ExampleCard',
  propsSchema: { additionalProperties: false, properties: {}, required: [], type: 'object' },
  reason: 'Fictitious example',
  status: 'admissible',
};
const contract = {
  adapterDigest: card.adapterDigest,
  contractDigest: hash(JSON.stringify(card)),
  id: card.id,
  propsSchema: card.propsSchema,
  reason: card.reason,
  status: card.status,
};

function fixture(contracts: object[] = [contract]) {
  const body = { contracts, format: 'ds-contract-snapshot/v1', id: 'example.widgets', runtimeDigest: opaqueDigest, version: '1.2.3' };
  const digest = hash(JSON.stringify(body));
  const ref = { id: body.id, version: body.version, digest };
  return {
    snapshot: { ...body, snapshotDigest: digest },
    document: { contractSnapshot: ref, sections: [] },
    manifest: { contractSnapshot: ref, components: [] },
    policy: { approvedSnapshots: [ref] },
  };
}

function verify({ snapshot, document, manifest, policy } = fixture()) {
  return verifyContractSnapshot(json(snapshot), json(document), json(manifest), policy);
}

describe('Focus contract snapshot JSON', () => {
  it.each([
    ['{"b":2,"a":1}', '{"a":1,"b":2}'],
    ['333333333.33333329', '333333333.3333333'],
    ['4.50', '4.5'],
    ['2e-3', '0.002'],
    ['0.000000000000000000000000001', '1e-27'],
    ['5e-324', '5e-324'],
    ['-0.0', '0'],
    ['{"\uFB33":1,"😀":2}', '{"😀":2,"\uFB33":1}'],
    ['["é","e\u0301"]', '["é","e\u0301"]'],
    ['"\\uD83D\\uDE00"', '"😀"'],
    ['9007199254740991', '9007199254740991'],
    ['{"2":2,"10":10,"text":"\\u000F\\/\\n"}', '{"10":10,"2":2,"text":"\\u000f/\\n"}'],
    ['[-5e-324,0.000001,1e-7,1.0000000000000002]', '[-5e-324,0.000001,1e-7,1.0000000000000002]'],
  ])('canonicalises %s', (input, expected) => {
    expect(canonicalizeSnapshotJson(bytes(input))).toBe(expected);
  });

  it.each([
    ['{"a":1,"\\u0061":2}', 'DUPLICATE_KEY'],
    ['{"__proto__":1,"__proto__":2}', 'DUPLICATE_KEY'],
    ['"\\uD800"', 'LONE_SURROGATE'],
    ['"\\uDC00"', 'LONE_SURROGATE'],
    ['NaN', 'INVALID_JSON'],
    ['Infinity', 'INVALID_JSON'],
    ['1e400', 'NON_FINITE_NUMBER'],
    ['9007199254740992', 'UNSAFE_INTEGER'],
    ['9007199254740993', 'UNSAFE_INTEGER'],
    ['1e30', 'UNSAFE_INTEGER'],
    ['9007199254740991.9', 'UNSAFE_INTEGER'],
    ['900719925474099200e-2', 'UNSAFE_INTEGER'],
    ['{"x":1,}', 'INVALID_JSON'],
    ['\uFEFFnull', 'INVALID_JSON'],
  ])('rejects %s', (input, code) => {
    expect(() => canonicalizeSnapshotJson(bytes(input))).toThrow(code);
  });

  it('rejects invalid UTF-8', () => {
    expect(() => canonicalizeSnapshotJson(Uint8Array.of(0xc0, 0xaf))).toThrow('INVALID_UTF8');
  });

  it('checks depth, key count, string length and numeric token length before canonicalisation', () => {
    expect(() => canonicalizeSnapshotJson(bytes('['.repeat(129) + '0' + ']'.repeat(129)))).toThrow('JSON_DEPTH_LIMIT');
    expect(() => canonicalizeSnapshotJson(json(Object.fromEntries(Array.from({ length: 257 }, (_, i) => [i, 0]))))).toThrow('JSON_PROPERTY_LIMIT');
    expect(() => canonicalizeSnapshotJson(json('😀'.repeat(16385)))).toThrow('JSON_STRING_LIMIT');
    expect(() => canonicalizeSnapshotJson(bytes('0.' + '0'.repeat(255)))).toThrow('JSON_NUMBER_LIMIT');
    expect(canonicalizeSnapshotJson(json('😀'.repeat(16384)))).toBe(JSON.stringify('😀'.repeat(16384)));
  });
});

describe('Focus contract snapshot integrity', () => {
  it('verifies both canonical digests and accepts opaque runtime and adapter digests', () => {
    const { snapshot, document, manifest, policy } = fixture();
    const reversed = (value: object) => Object.fromEntries(Object.entries(value).reverse());
    const reordered = reversed({ ...snapshot, contracts: [reversed(contract)] });
    expect(verifyContractSnapshot(json(reordered), json(document), json(manifest), policy))
      .toEqual(document.contractSnapshot);
  });

  it('detects a changed snapshot field', () => {
    const input = fixture();
    input.snapshot.runtimeDigest = 'sha256:' + '1'.repeat(64);
    expect(() => verify(input)).toThrow('SNAPSHOT_DIGEST_MISMATCH');
  });

  it('detects a changed contract even with a freshly approved outer digest', () => {
    expect(() => verify(fixture([{ ...contract, adapterDigest: 'sha256:' + '1'.repeat(64) }])))
      .toThrow('CONTRACT_DIGEST_MISMATCH');
  });

  it('refuses an unapproved digest', () => {
    const input = fixture();
    input.policy.approvedSnapshots = [{ ...input.policy.approvedSnapshots[0], digest: opaqueDigest }];
    expect(() => verify(input)).toThrow('SNAPSHOT_NOT_APPROVED');
  });

  it.each(['document', 'manifest'] as const)('requires an exact %s triple', (source) => {
    const input = fixture();
    for (const change of [{ id: 'example.other' }, { version: '^1.2.3' }, { digest: opaqueDigest }]) {
      input[source].contractSnapshot = { ...input.policy.approvedSnapshots[0], ...change };
      expect(() => verify(input)).toThrow('SNAPSHOT_REF_MISMATCH');
    }
  });

  it('refuses a document-supplied contract and policy', () => {
    const input = fixture();
    const document = { ...input.document, contracts: [contract], approvedSnapshots: input.policy.approvedSnapshots };
    expect(() => verify({ ...input, document })).toThrow('EMBEDDED_CONTRACTS');
  });

  it('refuses duplicate IDs before digest verification', () => {
    expect(() => verify(fixture([contract, contract]))).toThrow('CONTRACT_ORDER');
    expect(() => verify(fixture([contract, { ...contract, id: 'AnotherCard' }]))).toThrow('CONTRACT_ORDER');
  });

  it('bounds actual manifest bytes', () => {
    const input = fixture();
    const length = 1048576 - json({ ...input.manifest, padding: [] }).length;
    const padding = Array.from({ length: 65 }, () => '');
    const chars = length - (padding.length * 3 - 1);
    for (let index = 0; index < padding.length; index++) {
      padding[index] = 'x'.repeat(Math.min(16384, Math.max(0, chars - 16384 * index)));
    }
    const manifest = json({ ...input.manifest, padding });
    expect(manifest.length).toBe(1048576);
    const check = (inputBytes: Uint8Array) =>
      verifyContractSnapshot(json(input.snapshot), json(input.document), inputBytes, input.policy);
    expect(check(manifest)).toMatchObject({ id: input.snapshot.id });
    expect(() => check(bytes(new TextDecoder().decode(manifest) + ' '))).toThrow('JSON_BYTE_LIMIT');
  });
});
