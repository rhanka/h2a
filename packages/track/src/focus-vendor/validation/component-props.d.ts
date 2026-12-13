import type { ApprovedContract, AssetInventory, ValidationIssue } from './index.js';
type Rec = Record<string, unknown>;
export declare const admitApprovedSnapshot: (contracts: readonly ApprovedContract[], out: ValidationIssue[], b?: {
    n: number;
}) => void;
export declare const validateComponentProps: (node: Rec, path: string, contract: ApprovedContract, assets: ReadonlyMap<string, string>, out: ValidationIssue[]) => void;
export declare const buildAssetMap: (inv: AssetInventory | undefined, sources: unknown) => ReadonlyMap<string, string>;
export {};
