export declare const SNAPSHOT_BYTES = 16777216;
export declare function refuse(code: string): never;
/** Scan tokens and decoded keys iteratively before materialising the JSON tree. */
export declare function strictJson(bytes: Uint8Array, limit: number, budget: {
    nodes: number;
}): unknown;
export declare function canonicalizeSnapshotJson(bytes: Uint8Array): string;
