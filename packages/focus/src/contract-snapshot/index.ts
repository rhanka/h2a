import { baseDigest } from '../editing/digest.js';
import { refuse, SNAPSHOT_BYTES, strictJson } from './strict-json.js';

export { canonicalizeSnapshotJson } from './strict-json.js';

export type SnapshotRef = { id: string; version: string; digest: string };
export type SnapshotPolicy = { approvedSnapshots: readonly SnapshotRef[] };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse('EXPECTED_RECORD');
  return value as Record<string, unknown>;
}

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const snapshotId = /^[a-z][a-z0-9-]{0,62}(?:\.[a-z][a-z0-9-]{0,62})*$/u;
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*))*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/u;

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function exactRef(value: unknown, actual: SnapshotRef): boolean {
  const ref = record(value);
  return Object.keys(ref).length === 3 &&
    ref.id === actual.id && ref.version === actual.version && ref.digest === actual.digest;
}

/** Verify digest integrity and reference pinning. Admission also requires structural validation. */
export function verifyContractSnapshot(
  snapshotBytes: Uint8Array, documentBytes: Uint8Array, manifestBytes: Uint8Array, policy: SnapshotPolicy,
): SnapshotRef {
  const budget = { nodes: 0 };
  const { snapshotDigest, ...snapshot } = record(strictJson(snapshotBytes, SNAPSHOT_BYTES, budget));
  const document = record(strictJson(documentBytes, 67_108_864, budget));
  const manifest = record(strictJson(manifestBytes, 1_048_576, budget));
  for (const input of [document, manifest]) {
    if (['contract', 'contracts', 'approvedSnapshots', 'policy', 'runtimeDigest', 'adapterDigest']
      .some(key => Object.hasOwn(input, key))) refuse('EMBEDDED_CONTRACTS');
  }

  const { id, version, contracts, runtimeDigest, format } = snapshot;
  if (Object.keys(snapshot).length !== 5 || format !== 'ds-contract-snapshot/v1' ||
      !matches(snapshotId, id) || id.length > 128 || !matches(versionPattern, version) ||
      !matches(digestPattern, snapshotDigest) || !matches(digestPattern, runtimeDigest) ||
      !Array.isArray(contracts)) return refuse('INVALID_SNAPSHOT');
  if (contracts.length > 1024) refuse('CONTRACT_LIMIT');

  let previous = '';
  for (const item of contracts) {
    const contract = record(item);
    if (!matches(/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/u, contract.id) ||
        !matches(digestPattern, contract.contractDigest) ||
        !matches(digestPattern, contract.adapterDigest)) return refuse('INVALID_CONTRACT');
    if (contract.id <= previous) refuse('CONTRACT_ORDER');
    previous = contract.id;
  }

  const digest = baseDigest(snapshot);
  if (digest !== snapshotDigest) refuse('SNAPSHOT_DIGEST_MISMATCH');
  for (const item of contracts) {
    const { contractDigest, ...contract } = record(item);
    if (baseDigest(contract) !== contractDigest) refuse('CONTRACT_DIGEST_MISMATCH');
  }

  const actual = { id, version, digest };
  if (!exactRef(document.contractSnapshot, actual) || !exactRef(manifest.contractSnapshot, actual)) {
    refuse('SNAPSHOT_REF_MISMATCH');
  }
  if (!policy.approvedSnapshots.some(ref => exactRef(ref, actual))) refuse('SNAPSHOT_NOT_APPROVED');
  return actual;
}
