import { baseDigest, canonicalJson } from '../editing/digest.js';
import { refuse, SNAPSHOT_BYTES, strictJson } from './strict-json.js';
export { canonicalizeSnapshotJson } from './strict-json.js';

export type SnapshotRef = { id: string; version: string; digest: string };
export type SnapshotPolicy = { approvedSnapshots: readonly SnapshotRef[] };

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const snapshotId = /^[a-z][a-z0-9-]{0,62}(?:\.[a-z][a-z0-9-]{0,62})*$/u;
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*))*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/u;
const matches = (pattern: RegExp, value: unknown): value is string => typeof value === 'string' && pattern.test(value);
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : refuse('EXPECTED_RECORD');

const byName = (item: unknown) => record(item).name;
const identity = (item: unknown) => item;
const ordering: Record<string, (item: unknown) => unknown> = {
  contracts: item => record(item).id, components: item => record(item).id,
  slots: byName, signals: byName, events: byName,
  children: identity, required: identity, mediaTypes: identity, assetProps: item => record(item).path,
  checks: canonicalJson, actions: canonicalJson, enum: canonicalJson, oneOf: canonicalJson,
};
function checkOrder(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const [field, entries] of Object.entries(value)) {
    if (Array.isArray(entries) && Object.hasOwn(ordering, field)) {
      const keys = entries.map(ordering[field]);
      if (keys.some((key, index) => typeof key !== 'string' ||
          (index > 0 && key <= (keys[index - 1] as string)))) refuse('CONTRACT_ORDER');
      if (field === 'signals') {
        const bindings = entries.map(item => record(item).bind).filter(bind => bind !== undefined);
        if (new Set(bindings).size !== bindings.length) refuse('CONTRACT_ORDER');
      }
    }
    if (field === 'properties') Object.values(record(entries)).forEach(checkOrder);
    else if (Array.isArray(entries)) entries.forEach(checkOrder);
    else checkOrder(entries);
  }
}

/** Verify digest integrity and reference pinning. Admission also requires structural validation. */
export function verifyContractSnapshot(snapshotBytes: Uint8Array, documentBytes: Uint8Array,
  manifestBytes: Uint8Array, policy: SnapshotPolicy): SnapshotRef {
  const budget = { nodes: 0 };
  const { snapshotDigest, ...snapshot } = record(strictJson(snapshotBytes, SNAPSHOT_BYTES, budget));
  const document = record(strictJson(documentBytes, 67_108_864, budget));
  const manifest = record(strictJson(manifestBytes, 1_048_576, budget));
  const embedded = ['contract', 'contracts', 'approvedSnapshots', 'policy', 'runtimeDigest', 'adapterDigest'];
  if (embedded.some(key => Object.hasOwn(document, key) || Object.hasOwn(manifest, key))) refuse('EMBEDDED_CONTRACTS');
  if (Object.keys(manifest).length !== 2 || !Array.isArray(manifest.components)) refuse('MANIFEST_RECORD_INVALID');
  const { id, version, contracts, runtimeDigest, format } = snapshot;
  if (Object.keys(snapshot).length !== 5 || format !== 'ds-contract-snapshot/v1' ||
      !matches(snapshotId, id) || id.length > 128 || !matches(versionPattern, version) ||
      !matches(digestPattern, snapshotDigest) || !matches(digestPattern, runtimeDigest) ||
      !Array.isArray(contracts)) return refuse('INVALID_SNAPSHOT');
  if (contracts.length > 1024) refuse('CONTRACT_LIMIT');
  const nameRe = /^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/u, contractDigests = new Map<string, string>();
  for (const item of contracts) {
    const { id: cid, contractDigest, adapterDigest } = record(item);
    if (!matches(nameRe, cid) || ![contractDigest, adapterDigest].every(d => matches(digestPattern, d))) refuse('INVALID_CONTRACT');
    contractDigests.set(cid, contractDigest as string);
  }
  const mComps = manifest.components.map(i => ((r) => Object.keys(r).length === 2 && matches(nameRe, r.id) && matches(digestPattern, r.contractDigest) ? { id: r.id, contractDigest: r.contractDigest as string } : refuse('MANIFEST_RECORD_INVALID'))(record(i)));
  checkOrder({ contracts, components: manifest.components });
  const digest = baseDigest(snapshot);
  if (digest !== snapshotDigest) refuse('SNAPSHOT_DIGEST_MISMATCH');
  for (const item of contracts) {
    const { contractDigest, ...contract } = record(item);
    if (baseDigest(contract) !== contractDigest) refuse('CONTRACT_DIGEST_MISMATCH');
  }
  const exactRef = (value: unknown) => {
    const ref = record(value);
    return Object.keys(ref).length === 3 && ref.id === id && ref.version === version && ref.digest === digest;
  };
  if (!exactRef(document.contractSnapshot) || !exactRef(manifest.contractSnapshot)) refuse('SNAPSHOT_REF_MISMATCH');
  if (!policy.approvedSnapshots.some(exactRef)) refuse('SNAPSHOT_NOT_APPROVED');
  const expected = new Map<string, string>(), stack: unknown[] = Array.isArray(document.sections) ? [...document.sections] : [], rId = (v: unknown) => typeof v === 'string' ? (nameRe.test(v) ? v : v.startsWith('ui://sentropic/components/') && nameRe.test(v.slice(26)) ? v.slice(26) : undefined) : undefined;
  for (let cur = stack.pop(); cur !== undefined; cur = stack.pop()) if (cur && typeof cur === 'object' && !Array.isArray(cur) && (cur as Record<string, unknown>).kind === 'component') { const n = cur as Record<string, unknown>, cid = rId(n.component), cd = cid ? contractDigests.get(cid) : undefined; if (!cd) refuse('COMPONENT_UNKNOWN'); if (n.contractDigest !== cd) refuse('COMPONENT_CONTRACT_MISMATCH'); expected.set(cid!, cd); if (n.slots && typeof n.slots === 'object' && !Array.isArray(n.slots)) Object.values(n.slots).forEach(xs => Array.isArray(xs) && stack.push(...xs)); }
  mComps.forEach(({ id: cid, contractDigest }) => expected.get(cid) === undefined ? refuse('MANIFEST_COMPONENT_EXTRA') : expected.get(cid) !== contractDigest && refuse('MANIFEST_DIGEST_MISMATCH'));
  if (mComps.length !== expected.size) refuse('MANIFEST_COMPONENT_MISSING');
  return { id, version, digest };
}
