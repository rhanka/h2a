export { canonicalizeSnapshotJson } from './strict-json.js';
export type SnapshotRef = {
    id: string;
    version: string;
    digest: string;
};
export type SnapshotPolicy = {
    approvedSnapshots: readonly SnapshotRef[];
};
/** Verify digest integrity and reference pinning. Admission also requires structural validation. */
export declare function verifyContractSnapshot(snapshotBytes: Uint8Array, documentBytes: Uint8Array, manifestBytes: Uint8Array, policy: SnapshotPolicy): SnapshotRef;
