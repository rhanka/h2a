import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { canonicalizeSnapshotJson, verifyContractSnapshot } from '../../focus/dist/contract-snapshot/index.js';

const json = value => new TextEncoder().encode(JSON.stringify(value));
const digest = value => `sha256:${createHash('sha256').update(canonicalizeSnapshotJson(json(value))).digest('hex')}`;
const opaqueDigest = `sha256:${'0'.repeat(64)}`;

function approvedSnapshot(fields, { rows = [], components = [] } = {}) {
  const card = {
    id: 'ExampleCard', adapterDigest: opaqueDigest, status: 'admissible', reason: 'Example',
    propsSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    ...fields,
  };
  const body = {
    format: 'ds-contract-snapshot/v1', id: 'example.widgets', version: '1.2.3', runtimeDigest: opaqueDigest,
    contracts: [{ ...card, contractDigest: digest(card) }],
  };
  const ref = { id: body.id, version: body.version, digest: digest(body) };
  return () => verifyContractSnapshot(
    json({ ...body, snapshotDigest: ref.digest }),
    json({ contractSnapshot: ref, rows }),
    json({ contractSnapshot: ref, components }),
    { approvedSnapshots: [ref] },
  );
}

for (const [name, fields] of [
  ['nested required', { propsSchema: { properties: { required: { required: ['z', 'a'] } } } }],
  ['nested enum', { propsSchema: { items: { enum: [2, 10] } } }],
  ['oneOf', { propsSchema: { oneOf: [{ type: 'string' }, { type: 'boolean' }] } }],
  ['slots', { slots: [{ name: 'z' }, { name: 'a' }] }],
  ['children', { slots: [{ name: 'body', children: ['Z', 'A'] }] }],
  ['signals', { signals: [{ name: 'z' }, { name: 'a' }] }],
  ['duplicate signal bindings', { signals: [{ name: 'a', bind: 'value' }, { name: 'z', bind: 'value' }] }],
  ['events', { events: [{ name: 'z' }, { name: 'a' }] }],
  ['actions', { events: [{ name: 'change', actions: [{ state: 'a', action: 'toggle' }, { state: 'z', action: 'set' }] }] }],
  ['checks', { checks: [{ kind: 'sameLength' }, { kind: 'index' }] }],
  ['asset paths', { assetProps: [{ path: '/z' }, { path: '/a' }] }],
  ['mediaTypes', { assetProps: [{ path: '/image', mediaTypes: ['image/webp', 'image/png'] }] }],
  ['duplicate enum values', { propsSchema: { enum: ['a', 'a'] } }],
]) {
  test(`refuses noncanonical ${name} with matching approved digests`, () => {
    assert.throws(approvedSnapshot(fields), { message: 'CONTRACT_ORDER' });
  });
}

test('requires manifest component order by ID', () => {
  const components = ['Z', 'A'].map(id => ({ id, contractDigest: opaqueDigest }));
  assert.throws(approvedSnapshot({}, { components }), { message: 'CONTRACT_ORDER' });
});

test('accepts ordinal order with unsorted application arrays', () => {
  const fields = { propsSchema: { required: ['Z', 'a', '😀', '\uFB33'] } };
  const rows = [{ labels: ['z', 'a'], required: ['z', 'a'], slots: { body: ['Z', 'A'] } }];
  assert.equal(approvedSnapshot(fields, { rows })().id, 'example.widgets');
});
