import type { DiagramNode } from "../model.js";
import type { ValidationIssue, ValidationMode } from "./index.js";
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
        readonly allowedProfiles: readonly ["generic@2", "bpmn@2"];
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
export declare const fnv1a64Hex: (input: string) => string;
/** The DS lowers untyped Mermaid to process@1 or to generic@1 with its legacy flowchart flag. */
export declare function refuseLegacyWorkflow(section: DiagramNode, path: string): ValidationIssue | undefined;
export declare const hasArchi2Records: (section: DiagramNode) => boolean;
/** Diagnostic code of the `state@1` named-pseudo-state refusal (ruling named-pseudo-state). */
export declare const FOCUS_STATE1_NAMED_PSEUDO_STATE = "FOCUS_STATE1_NAMED_PSEUDO_STATE";
/**
 * `state@1` contract trap (architect ruling named-pseudo-state, verdict (a)): `initial` and `final`
 * are lifecycle pseudo-states rendered as unlabeled dots. An entity of such a kind carrying a
 * non-empty (trimmed) `name` or `label` therefore renders without its authored domain state — the
 * decision dossier silently loses a business state. Refuse it here, at the shared schema boundary,
 * so the h2a dossier build fails closed upstream and direct scene producers stay guarded, keeping
 * DS a pure renderer. `{label}` echoes the trimmed authored text, `{kind}` the pseudo-state kind.
 */
export declare const validateState1NamedPseudoStates: (section: DiagramNode, path: string) => readonly ValidationIssue[];
export declare const validateDiagramIntent: (section: DiagramNode, path: string, options?: {
    requireIntent?: boolean;
    mode?: ValidationMode;
}) => DiagramIntentResult;
