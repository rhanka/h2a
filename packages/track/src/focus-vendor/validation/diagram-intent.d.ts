import type { DiagramNode } from "../model.js";
import type { ValidationIssue } from "./index.js";
export declare const DIAGRAM_INTENT_NAMESPACE = "sentropic:diagram-intent";
export declare const DIAGRAM_INTENT_CONTRACT = "engram-diagram-intents-1";
export declare const DIAGRAM_INTENTS: {
    readonly "architecture-components": {
        readonly kind: "architecture";
        readonly viewKind: "component";
        readonly allowedProfiles: readonly ["archi@2", "generic@2"];
    };
    readonly "architecture-mixed-erd": {
        readonly kind: "architecture";
        readonly viewKind: "component";
        readonly allowedProfiles: readonly ["archi@2", "erd@1", "archi2-erd-bridge@1", "generic@2"];
    };
    readonly "architecture-deployment": {
        readonly kind: "architecture";
        readonly viewKind: "deployment";
        readonly allowedProfiles: readonly ["archi@2", "generic@2"];
    };
    readonly "process-flow": {
        readonly kind: "non-architecture";
        readonly viewKind: null;
        readonly allowedProfiles: readonly ["process@1", "bpmn@2"];
    };
    readonly "actor-sequence": {
        readonly kind: "non-architecture";
        readonly viewKind: null;
        readonly allowedProfiles: readonly ["sequence@1"];
    };
    readonly "state-lifecycle": {
        readonly kind: "non-architecture";
        readonly viewKind: null;
        readonly allowedProfiles: readonly ["state@1"];
    };
    readonly "data-model": {
        readonly kind: "non-architecture";
        readonly viewKind: null;
        readonly allowedProfiles: readonly ["erd@1"];
    };
    readonly "data-pipeline": {
        readonly kind: "non-architecture";
        readonly viewKind: null;
        readonly allowedProfiles: readonly ["dataflow@1"];
    };
};
export type DiagramPurpose = keyof typeof DIAGRAM_INTENTS;
export type DiagramIntentPayload = {
    contract: typeof DIAGRAM_INTENT_CONTRACT;
    purpose: DiagramPurpose;
    justification: string;
    subjectRepos?: readonly string[];
};
export type DiagramIntentResult = {
    readonly ok: true;
    readonly intent: DiagramIntentPayload | null;
    readonly viewKind: "component" | "deployment" | null;
    readonly isArchitecture: boolean;
} | {
    readonly ok: false;
    readonly issues: readonly ValidationIssue[];
};
export declare const DIAGRAM_INTENT_HELP: string;
export declare const fnv1a64Hex: (input: string) => string;
export declare const hasArchi2Records: (section: DiagramNode) => boolean;
export declare const validateDiagramIntent: (section: DiagramNode, path: string, options?: {
    requireIntent?: boolean;
}) => DiagramIntentResult;
