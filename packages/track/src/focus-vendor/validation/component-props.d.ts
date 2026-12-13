import type { ApprovedContract, AssetInventory, ValidationIssue } from './index.js';
type Rec = Record<string, unknown>;
export interface ComponentValidationCtx {
    readonly assets: ReadonlyMap<string, string>;
    readonly anchors: ReadonlySet<string>;
}
export declare const admitApprovedSnapshot: (contracts: readonly ApprovedContract[], out: ValidationIssue[], b?: {
    n: number;
    ck: number;
}) => void;
export declare const validateComponentProps: (node: Rec, path: string, contract: ApprovedContract, ctx: ComponentValidationCtx, out: ValidationIssue[]) => void;
export declare const checkComponentBudgets: (node: Rec, path: string, contract: ApprovedContract | undefined, st: {
    json: number;
    checks: number;
    bytes: number;
}, out: ValidationIssue[]) => void;
export declare const buildValidationCtx: (inv: AssetInventory | undefined, doc: Rec) => ComponentValidationCtx;
export {};
