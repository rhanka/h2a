/**
 * `@sentropic/focus/track` — the read binding over `@sentropic/track/read` (Focus-M1 L2).
 *
 * Per SPEC_VOL_FOCUS §4b L2: binds the private `packages/focus` render-core to the REAL
 * `@sentropic/track` read API, replacing L1's local `DecisionDossierViewFixture` type + mapper.
 * A `TrackReader` read is PURE / read-only / clockless — NO auth, NO identity, NO clock (the L4
 * write lot is where identity enters). This module:
 *   1. reads a real `DecisionDossierView` from a track event log via
 *      `new TrackReader(eventsPath).canevas(workspace, { baselineCommit, decisionId }).dossier`,
 *   2. reads the ordered `amendmentTrace(decisionId)` for the same decision,
 *   3. maps both into the concrete L1 `DecisionDossierDocument`.
 *
 * It binds to the VERSIONED `@sentropic/track/read` subpath (NOT track's non-versioned barrel) and
 * gates on `reader.contractVersion` (the additive-only READ contract — consumers gate on it).
 */
import { TrackReader } from "@sentropic/track/read";
/**
 * The major-compatible `@sentropic/track/read` READ contract this binding was written against.
 * The contract is additive-only within a major; we accept any matching major (gate below).
 */
export const EXPECTED_TRACK_READ_MAJOR = 1;
/** Thrown when the installed `@sentropic/track/read` contract major is incompatible. */
export class TrackContractMismatchError extends Error {
    actual;
    expectedMajor;
    constructor(actual, expectedMajor) {
        super(`@sentropic/track/read contract ${actual} is incompatible with focus/track ` +
            `(expects major ${expectedMajor}.x)`);
        this.actual = actual;
        this.expectedMajor = expectedMajor;
        this.name = "TrackContractMismatchError";
    }
}
/** Thrown when a `decisionId` is not present (or not a decision) in the read log. */
export class DecisionNotFoundError extends Error {
    decisionId;
    constructor(decisionId) {
        super(`decision ${decisionId} not found in the track read log`);
        this.decisionId = decisionId;
        this.name = "DecisionNotFoundError";
    }
}
const majorOf = (version) => {
    const major = Number.parseInt(version.split(".")[0] ?? "", 10);
    return Number.isNaN(major) ? -1 : major;
};
/** A `track` `Outcome` ('pending'|'go'|'no-go'|'deferred') → the focus outcome statement. */
const outcomeStatement = (outcome) => {
    switch (outcome) {
        case "go":
            return "GO — the decision is ratified.";
        case "no-go":
            return "NO-GO — the decision is declined.";
        case "deferred":
            return "DEFERRED — the decision is postponed.";
        case "pending":
            return "PENDING — the decision is not yet settled.";
    }
};
/** Map an `Option` (id/title/summary/pros?/cons?) into the focus `optionSet` body text. */
const optionBody = (option) => {
    const parts = [];
    if (option.pros !== undefined && option.pros.length > 0) {
        parts.push(`pros — ${option.pros.join(", ")}`);
    }
    if (option.cons !== undefined && option.cons.length > 0) {
        parts.push(`cons — ${option.cons.join(", ")}`);
    }
    return parts.length > 0 ? parts.join(", ") : undefined;
};
/**
 * Extract the comprehension evidence carried VERBATIM on the dossier's
 * `kind:'h2a-decision-dossier'` artifacts. ComprehensionEvidence is NESTED (not a top-level
 * sibling of the view): `dossier.artifacts[] → .comprehension[]`. We keep `subject` (the NAMED
 * attester/decider) intact — it is DISTINCT from any channel principal that merely relayed the
 * write (the anti-confused-deputy invariant: never launder the origin).
 */
const collectComprehension = (dossier) => {
    const out = [];
    for (const artifact of dossier.artifacts ?? []) {
        if (artifact.kind === "h2a-decision-dossier") {
            for (const ev of artifact.comprehension ?? []) {
                out.push(ev);
            }
        }
    }
    return out;
};
/** Map a track `ComprehensionEvidence` into the focus model's verbatim shape (subject intact). */
const toFocusComprehension = (ev) => ({
    subject: ev.subject,
    dossierHash: ev.dossierHash,
    ...(ev.sig !== undefined ? { signature: ev.sig.value } : {}),
});
/** Map a track `AmendmentStep` (seq/at/by/kind/prov/origin/...) into the focus amendment step. */
const toFocusAmendmentStep = (step) => ({
    at: step.at,
    // `by` is the actor on whose behalf the write was recorded; `origin` ('human'|'machine')
    // derives PURELY from `prov.proposed` — the machine origin is never laundered. We surface the
    // origin alongside the actor so the rendered trace is honest about machine-proposed steps.
    author: `${step.by} (${step.origin})`,
    summary: step.summary ?? step.kind,
});
/**
 * Build the focus `DecisionDossierDocument` sections from a real track `Dossier`:
 * a `prose` context node, one `question` per QA entry (préco = recommendation rationale when it
 * targets the answered option), an `optionSet` of the options, and a terminal `outcome` node.
 */
const buildSections = (view) => {
    const dossier = view.dossier;
    const sections = [];
    // A decision dossier carries at least one figure (P13). The Track dossier model has no diagram
    // slot, so the read binding surfaces the reference diagram the write path recorded. Absent on
    // dossiers that predate the invariant: history is rendered as it was written, never invented.
    if (dossier.diagram !== undefined) {
        sections.push({
            kind: "diagram",
            id: `${view.id}:diagram`,
            targetRef: `${view.id}:diagram`,
            sourceRef: dossier.diagram.sourceRef,
            renderComponent: dossier.diagram.renderComponent,
            alt: dossier.diagram.alt,
        });
    }
    sections.push({
        kind: "prose",
        id: `${view.id}:context`,
        targetRef: `${view.id}:context`,
        markdown: dossier.context,
        ...(dossier.questionId !== undefined ? { questionId: dossier.questionId } : {}),
    });
    for (const qa of dossier.qa) {
        sections.push(mapQa(qa));
    }
    const groups = new Map();
    for (const option of dossier.options) {
        const questionId = option.questionId ?? dossier.questionId;
        groups.set(questionId, [...(groups.get(questionId) ?? []), option]);
    }
    for (const [questionId, options] of groups) {
        const id = `${view.id}:options${questionId === undefined ? "" : `:${questionId}`}`;
        sections.push({
            kind: "optionSet",
            id,
            targetRef: id,
            title: "Options",
            ...(questionId !== undefined ? { questionId } : {}),
            options: options.map((opt) => ({
                kind: "option",
                id: opt.id,
                targetRef: opt.id,
                label: opt.title,
                consequence: opt.summary,
                ...(optionBody(opt) !== undefined ? { body: optionBody(opt) } : {}),
                // The annotation reflects the dossier's selection/recommendation, NOT a live action:
                // the selected option is 'accept'; the others are 'none' in this read-only snapshot.
                annotation: opt.id === dossier.selectedOptionId ? "accept" : "none",
                ...(dossier.recommendation?.optionId === opt.id
                    ? { annotationComment: dossier.recommendation.rationale }
                    : {}),
            })),
        });
    }
    sections.push({
        kind: "outcome",
        id: `${view.id}:outcome`,
        targetRef: `${view.id}:outcome`,
        modality: "decision",
        statement: outcomeStatement(view.outcome),
        ...(dossier.questionId !== undefined ? { questionId: dossier.questionId } : {}),
    });
    return sections;
};
const mapQa = (qa) => ({
    kind: "question",
    id: qa.id,
    targetRef: qa.id,
    question: qa.question,
    ...(qa.context !== undefined ? { context: qa.context } : {}),
    ...(qa.readingTimeMinutes !== undefined ? { readingTimeMinutes: qa.readingTimeMinutes } : {}),
    ...(qa.recommendedOptionId !== undefined ? { recommendedOptionId: qa.recommendedOptionId } : {}),
    ...(qa.recommendedAnswer !== undefined ? { recommendedAnswer: qa.recommendedAnswer } : {}),
    ...(qa.answer !== undefined ? { answer: qa.answer } : {}),
    // Snapshot state follows the recorded answer; reading metadata is carried verbatim.
    state: qa.answer !== undefined ? "answered" : "open",
});
/**
 * Map a REAL track `DecisionDossierView` + its ordered `amendmentTrace` into the concrete L1
 * `DecisionDossierDocument`. The comprehension evidence is carried VERBATIM from the nested
 * `dossier.artifacts[] (kind:'h2a-decision-dossier').comprehension[]` (subject/hash/sig intact).
 */
export const toDecisionDossierDocument = (view, amendmentTrace, meta) => {
    const comprehension = collectComprehension(view.dossier);
    const firstComprehension = comprehension[0];
    return {
        ref: view.id,
        subject: view.dossier.subject ?? view.workspace,
        title: view.title,
        ...(view.dossier.readability !== undefined ? { readability: view.dossier.readability } : {}),
        // The dossier hash is the integrity tag the attester signed over; surface the first one as the
        // snapshot hash when present, else fall back to the read cursor.
        hash: firstComprehension?.dossierHash ?? meta.cursor,
        cursor: meta.cursor,
        sections: buildSections(view),
        // The read is a snapshot: the affordances are surfaced disabled by the renderers; this binding
        // does not invent live actions (those are L3+/L4). We leave interactions empty here — the
        // canevas affordances are NOT laundered into the read-only doc.
        interactions: [],
        provenance: {
            source: meta.source,
            readAt: meta.readAt,
            ...(firstComprehension !== undefined
                ? { comprehensionEvidence: toFocusComprehension(firstComprehension) }
                : {}),
        },
        amendmentTrace: amendmentTrace.map(toFocusAmendmentStep),
    };
};
/**
 * Read a real decision from a track event log and project it into a `DecisionDossierDocument`.
 *
 * PURE / read-only / clockless: the `readAt` timestamp is CALLER-supplied (track holds no clock),
 * and no auth/identity is involved. The binding gates on `reader.contractVersion` (additive-only
 * READ contract) and throws `TrackContractMismatchError` on an incompatible major.
 *
 * @param eventsPath  path to the track event log (`.track/events.jsonl`)
 * @param query       workspace + baseline commit + decision id
 * @param readAt      caller-supplied ISO-8601 read timestamp (no clock in track)
 */
export const readDecisionDossier = (eventsPath, query, readAt) => {
    const reader = new TrackReader(eventsPath);
    if (majorOf(reader.contractVersion) !== EXPECTED_TRACK_READ_MAJOR) {
        throw new TrackContractMismatchError(reader.contractVersion, EXPECTED_TRACK_READ_MAJOR);
    }
    const canevas = reader.canevas(query.workspace, {
        baselineCommit: query.baselineCommit,
        decisionId: query.decisionId,
    });
    if (canevas.dossier === undefined) {
        throw new DecisionNotFoundError(query.decisionId);
    }
    const amendmentTrace = reader.amendmentTrace(query.decisionId);
    const cursor = reader.cursor();
    return toDecisionDossierDocument(canevas.dossier, amendmentTrace, {
        source: `track:${eventsPath}`,
        readAt,
        cursor: `count:${cursor.count}`,
    });
};
