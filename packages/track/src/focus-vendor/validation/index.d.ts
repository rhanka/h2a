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
export { DIAGRAM_INTENTS, DIAGRAM_INTENT_CONTRACT, DIAGRAM_INTENT_NAMESPACE, fnv1a64Hex, hasArchi2Records, validateDiagramIntent } from "./diagram-intent.js";
export type { DiagramIntentPayload, DiagramIntentResult, DiagramPurpose } from "./diagram-intent.js";
import type { DecisionDossierDocument, EvidenceSource, FocusDocument } from "../model.js";
/** Stable schema ID of the published DecisionDossierDocument asset. */
export declare const DOSSIER_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.0.0";
/** Version of the dossier schema, independent of the package version. */
export declare const DOSSIER_SCHEMA_VERSION = "1.0.0";
/** Stable v2.0.0 schema ID preserved for compatibility. */
export declare const DOSSIER_V2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.0.0";
/** Additive v1.1.0 schema ID (diagram by reference, section inputs, completion criterion). */
export declare const DOSSIER_V1_1_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.1.0";
/** Additive v2.1.0 schema ID (v2 embedded evidence + 1.1.0 section/diagram extensions). */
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
/** Absence means historical v1; unknown explicit versions always refuse. */
export declare const validateDecisionDossierStructure: (value: unknown) => ValidationResult<DecisionDossierDocument>;
/** The contract invariant's single message, shared by every surface (builder, gate, portable). */
export declare const MISSING_ILLUSTRATION_MESSAGE = "A Focus decision dossier needs at least one illustration; add a 'diagram', 'chart', or 'image' section (referencing sources[].id), or in schemaVersion 2 an annex 'table' block under annexes[].blocks[].";
/** An image source qualifies when its media type, its embedded bytes and its provenance all hold. */
export declare function isValidImageSource(s?: EvidenceSource): boolean;
/**
 * Contract invariant `focus.illustration-presence`: a non-report dossier carries at least one
 * qualifying illustration — a `diagram` section; under `schemaVersion: 2` an `image` section
 * resolving to a valid image source, or an annex block of kind `table`. Unreferenced `image/*`
 * entries sitting only in `sources[]` are evidence, never illustrations. v1 has no annex envelope
 * and no image source, so there the rule reduces to "at least one diagram". No `chart` carrier
 * exists in the schema yet, so none is claimed here.
 */
export declare function hasIllustration(doc: FocusDocument): boolean;
/**
 * Which side of the seal a document is read from. `authoring` is the default and the only mode that
 * enforces `focus.illustration-presence`: it guards the build (`buildFocusReleaseBundle`), `h2a focus
 * check` and the write admission. `history` presents a document that is already recorded in an
 * append-only journal, so it cannot be amended; there the rule is exempt (architect ruling
 * diagram-optional-history, option 1). The exemption is NARROW: only a zero-illustration dossier is
 * exempt. Any structure or conformity gate on an illustration actually present stays blocking.
 */
export type ValidationMode = "authoring" | "history";
export interface ValidationModeOptions {
    readonly mode?: ValidationMode;
}
/** Semantic layer on a structurally valid dossier. Empty means valid. */
export declare const validateDecisionDossierSemantics: (doc: DecisionDossierDocument, options?: ValidationModeOptions) => ValidationIssue[];
/** Full validation: structure first, then semantics. `mode` defaults to `authoring`. */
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
