/**
 * Focus document model — the CONCRETE decision-dossier specialization (Focus-M1 L1).
 *
 * Per SPEC_VOL_FOCUS §3: a Focus is a renderable + interactive document over track data.
 * This file models the `DecisionDossierDocument` — the FIRST focus TYPE (a FocusDocument
 * whose primary outcome modality is a decision). ReportDocument reuses the evidence envelope
 * for explicitly informational reports, without decision nodes or interactions.
 *
 * This is the read-only FocusSnapshot split: affordances render as DISABLED metadata only
 * (no live commands). Live drivers (FocusLiveSession) are deferred (L3+).
 */
/**
 * A stable reference to the source entity this document projects (e.g. a track decision id).
 * Opaque at L1 (fixture-driven); L2 binds it to the real track `DecisionDossierView`.
 */
export type FocusRef = string;
/**
 * A stable reference to a rendered element — every rendered node is an interaction target.
 * At L1 these are inert (affordances are disabled metadata); they exist so L3+ live drivers
 * can route commands without re-deriving identity.
 */
export type TargetRef = string;
/** Outcome modalities. The decision-dossier's primary modality is `decision`. */
export type OutcomeModality = "decision" | "orientation" | "amendment" | "comment";
/** Diagram syntaxes. Diagrams render as a FENCED fallback only at L1 (no diagram adapter). */
export type DiagramSyntax = "mermaid" | "plantuml";
/** Q/R validation state for a `question` node (recommendation = préco). */
export type QuestionValidationState = "open" | "answered" | "validated";
/** Annotation state for an `option` node (Claude-style accept/reject/comment). */
export type OptionAnnotationState = "none" | "accept" | "reject" | "comment";
/** Base fields shared by every rendered node: a stable id + an interaction target ref. */
interface FocusNodeBase {
    readonly id: string;
    readonly targetRef: TargetRef;
    /** v2 only; the legacy closed validator refuses this field. */
    readonly citationRefs?: readonly string[];
}
/** One explicit input reference attached to a prose or question section. */
export interface SectionInput {
    readonly ref: string;
    readonly kind: string;
    readonly label?: string;
}
/** Markdown prose body. The renderer injects the markdown→string conversion (host hook). */
export interface ProseNode extends FocusNodeBase {
    readonly kind: "prose";
    readonly markdown: string;
    /** Explicit question covered by any choice discussed in this prose. */
    readonly questionId?: string;
    /** Optional typed input references consumed by this section. */
    readonly inputs?: readonly SectionInput[];
    /** Optional single-sentence completion criterion for this section. */
    readonly completionCriterion?: string;
}
/** A question with a recommended answer (préco) and a validation state. */
export interface QuestionNode extends FocusNodeBase {
    readonly kind: "question";
    readonly question: string;
    /** The recommended answer (préco). Optional — a question may be open with no préco yet. */
    readonly recommendedAnswer?: string;
    /** Recommended option among those linked to this question; reason in recommendedAnswer. */
    readonly recommendedOptionId?: string;
    /** The actual answer, when answered. */
    readonly answer?: string;
    readonly state: QuestionValidationState;
    /**
     * Readability: the decision context in plain words (what the owner needs to
     * know to answer in ~2 minutes). Optional at schema level; the readability
     * gate requires it before presentation.
     */
    readonly context?: string;
    /**
     * Readability: estimated reading time for this question (minutes, ≤ 2).
     * Optional at schema level; the readability gate requires it.
     */
    readonly readingTimeMinutes?: number;
    /** Optional typed input references consumed by this question. */
    readonly inputs?: readonly SectionInput[];
    /** Optional single-sentence completion criterion for this question. */
    readonly completionCriterion?: string;
}
/** A single option/proposal/alternative with a Claude-style annotation state. */
export interface OptionNode extends FocusNodeBase {
    readonly kind: "option";
    readonly label: string;
    readonly body?: string;
    readonly annotation: OptionAnnotationState;
    /** Optional free-text comment carried with a `comment` annotation. */
    readonly annotationComment?: string;
    /**
     * Readability: the one-line consequence of this option for the owner.
     * Optional at schema level; the readability gate requires it.
     */
    readonly consequence?: string;
}
/** A set of mutually-related options/proposals. */
export interface OptionSetNode extends FocusNodeBase {
    readonly kind: "optionSet";
    readonly title?: string;
    readonly options: readonly OptionNode[];
    /**
     * Readability: the id of the explicit question these options answer.
     * Optional at schema level; the readability gate requires it so no choice
     * is ever implied without an explicit question (no hidden decision).
     */
    readonly questionId?: string;
}
/** The modality-tagged outcome of the focus. */
export interface OutcomeNode extends FocusNodeBase {
    readonly kind: "outcome";
    readonly modality: OutcomeModality;
    readonly statement: string;
    /** The explicit question this decision, orientation or amendment resolves. */
    readonly questionId?: string;
}
/** One ordered step of the amendment trace. */
export interface AmendmentStep {
    readonly at: string;
    readonly author: string;
    readonly summary: string;
}
/** The ordered amendment trace, rendered as a section. */
export interface AmendmentTraceNode extends FocusNodeBase {
    readonly kind: "amendmentTrace";
    readonly steps: readonly AmendmentStep[];
}
/** Inline diagram: carries syntax + source and an optional diagram-core scene. */
export interface InlineDiagramNode extends FocusNodeBase {
    readonly kind: "diagram";
    readonly syntax: DiagramSyntax;
    readonly source: string;
    readonly alt: string;
    /** diagram-core SemanticDocument without views or geometry.
     * Kept as plain JSON; profile validity is checked by the DS scene bridge. */
    readonly scene?: Readonly<Record<string, unknown>>;
    readonly sourceRef?: undefined;
    readonly renderComponent?: undefined;
}
/** Reference diagram: carries sourceRef + renderComponent, resolved by the host. */
export interface ReferenceDiagramNode extends FocusNodeBase {
    readonly kind: "diagram";
    readonly sourceRef: string;
    readonly renderComponent: string;
    readonly alt: string;
    readonly syntax?: undefined;
    readonly source?: undefined;
    readonly scene?: undefined;
}
/** A diagram: inline (syntax + source) or by reference (sourceRef + renderComponent). */
export type DiagramNode = InlineDiagramNode | ReferenceDiagramNode;
/** The node families needed to render a decision-dossier. */
export interface TextSlotNode {
    readonly kind: 'text';
    readonly text: string;
}
export type SlotNode = ComponentSection | TextSlotNode;
export interface ComponentSection {
    readonly kind: 'component';
    readonly id: string;
    readonly component: string;
    readonly contractDigest: string;
    readonly props: {
        readonly values: Readonly<Record<string, unknown>>;
        readonly state?: Readonly<Record<string, unknown>>;
        readonly on?: Readonly<Record<string, unknown>>;
    };
    readonly slots?: Readonly<Record<string, readonly SlotNode[]>>;
    readonly caption?: string;
    readonly alt?: string;
    readonly accessibleName?: string;
    readonly citationRefs?: undefined;
}
export type FocusNode = ProseNode | QuestionNode | OptionSetNode | OutcomeNode | AmendmentTraceNode | DiagramNode | ComponentSection;
/**
 * An affordance = a potential interaction surfaced on the snapshot. At L1 these are DISABLED
 * metadata only (read-only FocusSnapshot): no live command is submitted. L3+ FocusLiveSession
 * maps an affordance name → a track WorkEventKind. Never invent kinds.
 */
export interface Affordance {
    readonly name: string;
    /**
     * The target this affordance would act on. Resolves to the dossier `ref`
     * (whole-dossier amend), a section `id`/`targetRef`, or a nested option
     * `id`/`targetRef` — the same resolution scope the validator enforces.
     */
    readonly targetRef: TargetRef;
    /** Human-readable label for the disabled-affordance metadata. */
    readonly label: string;
    /**
     * Always `false` at L1 — the snapshot is read-only. Kept explicit so renderers print the
     * disabled state and L3+ can flip it for live sessions.
     */
    readonly enabled: false;
}
/**
 * Comprehension evidence carried VERBATIM from the dossier artifacts (subject/dossierHash/sig
 * intact, NOT re-derived lineage — the confused-deputy fix). At L1 it is opaque provenance.
 */
export interface ComprehensionEvidence {
    readonly subject: string;
    readonly dossierHash: string;
    readonly signature?: string;
}
/** Provenance of the projection (where the data came from + when it was read). */
export interface FocusProvenance {
    readonly source: string;
    readonly readAt: string;
    readonly comprehensionEvidence?: ComprehensionEvidence;
}
/** One glossary entry: an opaque code mapped to plain words for the reader. */
export interface GlossaryEntry {
    readonly term: string;
    readonly definition: string;
}
/**
 * Dossier-level readability statement: owner traceability, plain-words stakes,
 * the reading budget the per-question times must fit, and the glossary that
 * defines every code shown to the reader. Entirely optional at schema level
 * (backward compatible); the readability gate requires it before presentation.
 */
export interface DossierReadability {
    /**
     * The owner's literal request this dossier serves, quoted verbatim
     * (traceability). Exactly one of `ownerRequestQuote` / `noOwnerRequest`.
     */
    readonly ownerRequestQuote?: string;
    /**
     * Explicit flag: no owner request backs this dossier. Blocks presentation
     * until a request is quoted — never present a dossier carrying it.
     */
    readonly noOwnerRequest?: boolean;
    /** Why this matters to the owner, in plain words (not internal jargon). */
    readonly stakes?: string;
    /** Declared impact: low (reversible), medium (cost/disruption), high (lasting impact). */
    readonly stakesLevel?: "low" | "medium" | "high";
    /** Total reading budget in minutes (≤ 30), proportionate to the stakes. */
    readonly readingBudgetMinutes?: number;
    /** Every code shown to the reader, defined in plain words. */
    readonly glossary?: readonly GlossaryEntry[];
}
/**
 * The CONCRETE decision-dossier document — a FocusDocument whose primary outcome modality is a
 * decision. Maps to track `DecisionDossierView{outcome,dossier,comprehensionEvidence}` +
 * `amendmentTrace` (wired for real at L2).
 */
export interface DecisionDossierDocumentV1 {
    readonly ref: FocusRef;
    readonly subject: string;
    readonly title: string;
    /** OCC base hash for the snapshot — used by L3+ reconcile; inert metadata at L1. */
    readonly hash: string;
    /** Read cursor / version marker from the source. */
    readonly cursor: string;
    readonly sections: readonly FocusNode[];
    /** Disabled-affordance metadata (read-only snapshot). */
    readonly interactions: readonly Affordance[];
    readonly provenance: FocusProvenance;
    readonly amendmentTrace: readonly AmendmentStep[];
    /**
     * Readability statement. Optional at schema level (backward compatible);
     * the readability gate (`@sentropic/focus/validate`) requires it and
     * refuses presentation without it.
     */
    readonly readability?: DossierReadability;
}
/** Original bytes are stored once. Origin is provenance data, never a reader fetch. */
export interface EvidenceSource {
    readonly id: string;
    readonly title: string;
    readonly origin: {
        readonly uri: string;
    } | {
        readonly repo: string;
        readonly revision: string;
        readonly path: string;
    };
    readonly mediaType: string;
    readonly encoding: 'base64';
    readonly data: string;
    readonly sha256: string;
    readonly size: number;
    readonly width?: number;
    readonly height?: number;
    readonly alt?: string;
}
export interface EvidenceCitation {
    readonly id: string;
    readonly sourceId: string;
    readonly label: string;
    /** Lines are 1-based, inclusive; CRLF is one separator; trailing empty line counts. */
    readonly locator: {
        readonly kind: 'lines';
        readonly start: number;
        readonly end: number;
    } | {
        readonly kind: 'image';
        readonly caption: string;
    };
}
export interface EvidenceGroup {
    readonly id: string;
    readonly summary: string;
    readonly citationRefs: readonly string[];
    readonly sourceRefs: readonly string[];
}
export type AnnexBlock = {
    readonly kind: 'text' | 'code';
    readonly text: string;
    readonly language?: string;
} | {
    readonly kind: 'table';
    readonly columns: readonly string[];
    readonly rows: readonly (readonly string[])[];
} | {
    readonly kind: 'references';
    readonly citationRefs: readonly string[];
};
export interface EvidenceAnnex {
    readonly id: string;
    readonly title: string;
    readonly summary: string;
    readonly blocks: readonly AnnexBlock[];
    readonly backRefs: readonly string[];
}
export interface DecisionDossierDocumentV2 extends DecisionDossierDocumentV1 {
    readonly schemaVersion: 2;
    readonly sources: readonly EvidenceSource[];
    readonly citations: readonly EvidenceCitation[];
    readonly evidenceGroups: readonly EvidenceGroup[];
    readonly annexes: readonly EvidenceAnnex[];
}
export interface DecisionDossierDocumentV2_1 extends Omit<DecisionDossierDocumentV2, 'schemaVersion'> {
    readonly schemaVersion: 2.1;
    readonly contractSnapshot?: {
        readonly id: string;
        readonly version: string;
        readonly digest: string;
    };
}
export type DecisionDossierDocument = DecisionDossierDocumentV1 | DecisionDossierDocumentV2 | DecisionDossierDocumentV2_1;
/** Explicit informational document; decision nodes and interactions are refused at validation. */
export interface ReportDocument extends DecisionDossierDocumentV2 {
    readonly kind: 'report';
}
export type FocusDocument = DecisionDossierDocument | ReportDocument;
export declare const isReportDocument: (doc: FocusDocument) => doc is ReportDocument;
export declare const isEvidenceDossier: (doc: FocusDocument) => doc is DecisionDossierDocumentV2 | DecisionDossierDocumentV2_1 | ReportDocument;
export {};
