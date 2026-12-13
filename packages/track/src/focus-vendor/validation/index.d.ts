/**
 * `@sentropic/focus/validate` — the typed runtime validator for the
 * `DecisionDossierDocument` (contract §4.2, R4).
 *
 * Two layers, matching the published JSON Schema asset
 * (`schemas/decision-dossier-document.v1.schema.json`,
 * `urn:sentropic:focus:DecisionDossierDocument:1.0.0`):
 *
 *   1. structure — closed shape check (unknown fields, wrong types, bad enums,
 *      an enabled snapshot interaction all refuse);
 *   2. semantics — unique node IDs, interaction targets resolvable to the
 *      dossier ref, a section id/targetRef or a nested option id/targetRef,
 *      an opaque provenance source binding (any string, per the published
 *      schema), and comprehension evidence whose dossier hash still matches
 *      the snapshot hash.
 *
 * Pure and dependency-free: no I/O, no clock, no mutation of the input.
 * Every recorded issue is a refusal — the schema is closed.
 */
import type { ReadabilityOptions } from "./readability.js";
export { PROSE_LIMITS, READABILITY_LIMITS, READABILITY_BUDGETS, validateDecisionDossierReadability } from "./readability.js";
export type { ProseLimits, ProseLengthOptions, ReadabilityOptions, ReadabilityProfile } from "./readability.js";
export { DIAGRAM_INTENTS, DIAGRAM_INTENT_CONTRACT, DIAGRAM_INTENT_NAMESPACE, FOCUS_STATE1_NAMED_PSEUDO_STATE, fnv1a64Hex, hasArchi2Records, validateDiagramIntent, validateState1NamedPseudoStates } from "./diagram-intent.js";
export type { DiagramIntentPayload, DiagramIntentResult, DiagramPurpose } from "./diagram-intent.js";
import type { ComponentSection, DecisionDossierDocument, FocusDocument } from "../model.js";
/** Stable schema ID of the published DecisionDossierDocument asset. */
export declare const DOSSIER_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.0.0";
/** Version of the dossier schema, independent of the package version. */
export declare const DOSSIER_SCHEMA_VERSION = "1.0.0";
/** Stable v2.0.0 schema ID preserved for compatibility. */
export declare const DOSSIER_V2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.0.0";
/** Additive v1.1.0 schema ID (diagram by reference, section inputs, completion criterion). */
export declare const DOSSIER_V1_1_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.1.0";
/** Explicit v2.1 decision dossier schema ID. */
export declare const DOSSIER_V2_1_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.1.0";
/** Decision dossier v1 schema ID. */
export declare const DOSSIER_V1_2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.2.0";
/** Decision dossier v2 schema ID with embedded evidence. */
export declare const DOSSIER_V2_2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.2.0";
/** Informational report schema ID. */
export declare const REPORT_V1_1_SCHEMA_ID = "urn:sentropic:focus:ReportDocument:1.1.0";
/** One machine-checkable validation failure. */
export interface ValidationIssue {
    /** JSON-path-style location, e.g. `$.sections[2].options[0].annotation`. */
    readonly path: string;
    /** Stable machine code (`missing_field`, `duplicate_id`, …). */
    readonly code: string;
    /** Human-readable detail; never echoes secrets (dossiers carry none). */
    readonly message: string;
}
export type ValidationResult<T> = {
    readonly ok: true;
    readonly value: T;
} | {
    readonly ok: false;
    readonly issues: readonly ValidationIssue[];
};
/** Thrown by {@link assertDecisionDossierDocument} on an invalid dossier. */
export declare class DecisionDossierValidationError extends Error {
    readonly issues: readonly ValidationIssue[];
    constructor(issues: readonly ValidationIssue[]);
}
export declare const COMPONENT_MAX_DEPTH = 8, COMPONENT_MAX_NODES = 512, COMPONENT_BUDGETS: {
    readonly maxDepth: 8;
    readonly maxNodes: 512;
    readonly maxJsonNodes: 1000000;
    readonly maxPropsDepth: 8;
    readonly maxPropsBytes: 262144;
    readonly maxDataItems: 1000;
    readonly maxSlotChildren: 64;
    readonly maxSlotText: 4096;
    readonly maxInstantiatedChecks: 65536;
};
export type AssetInventory = Readonly<Record<string, string | {
    readonly mediaType: string;
    readonly digest?: string;
}>> | ReadonlyMap<string, string | {
    readonly mediaType: string;
    readonly digest?: string;
}> | {
    readonly format: 'focus-asset-inventory/v1';
    readonly assets: readonly {
        readonly id: string;
        readonly mediaType: string;
        readonly file?: string;
        readonly digest?: string;
    }[];
};
export interface ApprovedContract {
    readonly id: string;
    readonly contractDigest: string;
    readonly status?: string;
    readonly propsSchema?: unknown;
    readonly slots?: readonly {
        readonly name: string;
        readonly min?: number;
        readonly max?: number;
        readonly children?: readonly string[];
        readonly text?: boolean;
    }[];
    readonly signals?: readonly {
        readonly name: string;
        readonly bind: string;
        readonly schema: unknown;
    }[];
    readonly events?: readonly {
        readonly name: string;
        readonly payloadSchema: unknown;
        readonly actions: readonly Record<string, unknown>[];
    }[];
    readonly checks?: readonly Record<string, unknown>[];
    readonly assetProps?: readonly {
        readonly path: string;
        readonly mediaTypes: readonly string[];
    }[];
}
export interface ApprovedContractSnapshot {
    readonly id: string;
    readonly version: string;
    readonly snapshotDigest: string;
    readonly contracts: readonly ApprovedContract[];
}
export declare const collectComponentAnchors: (section: ComponentSection, path: string, out?: {
    push(e: {
        readonly id: string;
        readonly family: "section";
        readonly kind: string;
        readonly path: string;
    }): number;
}) => {
    readonly id: string;
    readonly family: "section";
    readonly kind: string;
    readonly path: string;
}[];
/** Absence means historical v1; unknown explicit versions always refuse. */
export declare const validateDecisionDossierStructure: (value: unknown, options?: ValidationModeOptions) => ValidationResult<DecisionDossierDocument>;
/** Retained for callers that distinguish authored and recorded dossiers. */
export type ValidationMode = "authoring" | "history";
export interface ValidationModeOptions {
    readonly mode?: ValidationMode;
    readonly contractSnapshot?: ApprovedContractSnapshot;
    readonly assetInventory?: AssetInventory;
}
/** Semantic layer on a structurally valid dossier. Empty means valid. */
export declare const validateDecisionDossierSemantics: (doc: DecisionDossierDocument, _options?: ValidationModeOptions) => ValidationIssue[];
/** Full validation: structure first, then semantics. */
export declare const validateDecisionDossierDocument: (value: unknown, options?: ValidationModeOptions) => ValidationResult<DecisionDossierDocument>;
/** Parse or throw {@link DecisionDossierValidationError}. */
export declare const assertDecisionDossierDocument: (value: unknown) => DecisionDossierDocument;
/** Presentation requires the backward-compatible structure AND the readability gate. */
export declare const validateDecisionDossierForPresentation: (value: unknown, options?: ReadabilityOptions & ValidationModeOptions) => ValidationResult<DecisionDossierDocument>;
/** Refuse before any presentation or host rendering hook runs. */
export declare const assertDecisionDossierForPresentation: (value: unknown, options?: ReadabilityOptions & ValidationModeOptions) => DecisionDossierDocument;
/** A separate schema identity: the four published decision schemas remain frozen. */
export declare const REPORT_SCHEMA_ID = "urn:sentropic:focus:ReportDocument:1.0.0";
/** Explicit dispatch; legacy decision APIs deliberately remain decision-only (including N3). */
export declare const validateFocusDocument: (value: unknown, options?: ValidationModeOptions) => ValidationResult<FocusDocument>;
export declare const assertFocusDocument: (value: unknown) => FocusDocument;
export declare const validateFocusForPresentation: (value: unknown, options?: ReadabilityOptions & ValidationModeOptions) => ValidationResult<FocusDocument>;
export declare const assertFocusForPresentation: (value: unknown, options?: ReadabilityOptions & ValidationModeOptions) => FocusDocument;
