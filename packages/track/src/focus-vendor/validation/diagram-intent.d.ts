import type { DiagramNode } from "../model.js";
import type { ValidationIssue } from "./index.js";
export declare const DIAGRAM_INTENT_NAMESPACE = "sentropic:diagram-intent";
export declare const DIAGRAM_INTENT_CONTRACT = "engram-diagram-intents-1";
/**
 * R1 interim gate: an architecture view boxes components only.
 *
 * Closed list of `(profile, type)` pairs refused inside an architecture view,
 * copied from the profile declarations published in `@sentropic/engram`
 * (`dist/archi.js:1416` `ARCHIMATE_CATALOGUE`, materialised at `:1679-1698`,
 * governed at `:1798`): every `archimate@2` type whose `aspect` is
 * `"behaviour"`. `generic@2` publishes no step/decision entity type
 * (`dist/archi.js:1554-1600`), so its side of the list is empty; a `generic@2`
 * box is refused in such a view by the typed-profile gate instead
 * (`archi_intent_invalid`), legend and legend-key records excepted. Nothing is
 * inferred from a category at runtime and no label is ever read.
 */
export declare const ARCHI2_REFUSED_ENTITY_TYPES: readonly ["application-event", "application-function", "application-interaction", "application-process", "application-service", "business-event", "business-function", "business-interaction", "business-process", "business-service", "capability", "course-of-action", "implementation-event", "technology-event", "technology-function", "technology-interaction", "technology-process", "technology-service", "value-stream", "work-package"];
export declare const DIAGRAM_INTENTS: {
    readonly "architecture-components": {
        readonly kind: "architecture";
        readonly viewKind: "component";
        readonly allowedProfiles: readonly ["archi@2", "archimate@2"];
    };
    readonly "architecture-mixed-erd": {
        readonly kind: "architecture";
        readonly viewKind: "component";
        readonly allowedProfiles: readonly ["archi@2", "archimate@2", "erd@1", "archi2-erd-bridge@1"];
    };
    readonly "architecture-deployment": {
        readonly kind: "architecture";
        readonly viewKind: "deployment";
        readonly allowedProfiles: readonly ["archi@2", "archimate@2"];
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
