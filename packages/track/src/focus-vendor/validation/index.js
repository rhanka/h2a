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
import { validateDecisionDossierReadability } from "./readability.js";
import { checkEvidence } from './evidence.js';
import { decodeEvidence } from './evidence-bytes.js';
import { imageDimensions, MAX_EMBEDDED_BYTES } from './evidence-shape.js';
import { isEvidenceDossier } from "../model.js";
import { hasArchi2Records, validateDiagramIntent, validateState1NamedPseudoStates } from "./diagram-intent.js";
export { PROSE_LIMITS, READABILITY_LIMITS, READABILITY_BUDGETS, validateDecisionDossierReadability } from "./readability.js";
export { DIAGRAM_INTENTS, DIAGRAM_INTENT_CONTRACT, DIAGRAM_INTENT_NAMESPACE, FOCUS_STATE1_NAMED_PSEUDO_STATE, fnv1a64Hex, hasArchi2Records, validateDiagramIntent, validateState1NamedPseudoStates } from "./diagram-intent.js";
/** Stable schema ID of the published DecisionDossierDocument asset. */
export const DOSSIER_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.0.0";
/** Version of the dossier schema, independent of the package version. */
export const DOSSIER_SCHEMA_VERSION = "1.0.0";
/** Stable v2.0.0 schema ID preserved for compatibility. */
export const DOSSIER_V2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.0.0";
/** Additive v1.1.0 schema ID (diagram by reference, section inputs, completion criterion). */
export const DOSSIER_V1_1_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.1.0";
/** Additive v2.1.0 schema ID (v2 embedded evidence + 1.1.0 section/diagram extensions). */
export const DOSSIER_V2_1_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.1.0";
/** Decision dossier v1 schema ID. */
export const DOSSIER_V1_2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.2.0";
/** Decision dossier v2 schema ID with embedded evidence. */
export const DOSSIER_V2_2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.2.0";
/** Informational report schema ID. */
export const REPORT_V1_1_SCHEMA_ID = "urn:sentropic:focus:ReportDocument:1.1.0";
/** Thrown by {@link assertDecisionDossierDocument} on an invalid dossier. */
export class DecisionDossierValidationError extends Error {
    issues;
    constructor(issues) {
        super(`invalid DecisionDossierDocument: ${issues
            .map((issue) => `${issue.path} ${issue.code}: ${issue.message}`)
            .join("; ")}`);
        this.name = "DecisionDossierValidationError";
        this.issues = issues;
    }
}
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const issue = (path, code, message) => ({
    path,
    code,
    message,
});
/**
 * Closed-object check: unknown keys refuse, required keys must be present,
 * and `stringKeys` members must be strings when present (a missing required
 * string key therefore yields exactly one `missing_field`).
 */
const checkClosedObject = (value, path, allowed, required, stringKeys, issues) => {
    if (!isRecord(value)) {
        issues.push(issue(path, "invalid_type", "expected an object"));
        return undefined;
    }
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(value)) {
        if (!allowedSet.has(key)) {
            issues.push(issue(`${path}.${key}`, "unknown_field", "field not in the closed schema"));
        }
    }
    for (const key of required) {
        if (value[key] === undefined) {
            issues.push(issue(`${path}.${key}`, "missing_field", "required field is missing"));
        }
    }
    for (const key of stringKeys) {
        if (value[key] !== undefined && typeof value[key] !== "string") {
            issues.push(issue(`${path}.${key}`, "invalid_type", "expected a string"));
        }
    }
    return value;
};
const checkEnum = (value, path, allowed, issues) => {
    if (typeof value !== "string" || !allowed.includes(value)) {
        issues.push(issue(path, "invalid_enum", `expected one of: ${allowed.join(" | ")}`));
    }
};
const TOP_REQUIRED = [
    "ref",
    "subject",
    "title",
    "hash",
    "cursor",
    "sections",
    "interactions",
    "provenance",
    "amendmentTrace",
];
const TOP_STRINGS = ["ref", "subject", "title", "hash", "cursor"];
/** Backward-compatible readability fields: optional at schema level, enforced by the gate. */
const TOP_ALLOWED = [...TOP_REQUIRED, "readability"];
const checkOptionNode = (value, path, issues) => {
    const start = issues.length;
    const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "label", "body", "annotation", "annotationComment", "consequence"], ["kind", "id", "targetRef", "label", "annotation"], ["id", "targetRef", "label", "body", "annotationComment", "consequence"], issues);
    if (node === undefined)
        return undefined;
    if (node["kind"] !== "option") {
        issues.push(issue(`${path}.kind`, "invalid_discriminator", 'expected "option"'));
    }
    checkEnum(node["annotation"], `${path}.annotation`, ["none", "accept", "reject", "comment"], issues);
    if (issues.length !== start)
        return undefined;
    return {
        kind: "option",
        id: node["id"],
        targetRef: node["targetRef"],
        label: node["label"],
        ...(typeof node["body"] === "string" ? { body: node["body"] } : {}),
        annotation: node["annotation"],
        ...(typeof node["annotationComment"] === "string"
            ? { annotationComment: node["annotationComment"] }
            : {}),
        ...(typeof node["consequence"] === "string" ? { consequence: node["consequence"] } : {}),
    };
};
const checkAmendmentStep = (value, path, issues) => {
    const start = issues.length;
    const step = checkClosedObject(value, path, ["at", "author", "summary"], ["at", "author", "summary"], ["at", "author", "summary"], issues);
    if (step === undefined || issues.length !== start)
        return undefined;
    return { at: step["at"], author: step["author"], summary: step["summary"] };
};
const SOURCE_REF_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/;
const RENDER_COMPONENT_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;
const checkNonBlank = (value, path, issues) => {
    if (typeof value === "string" && value.trim().length === 0) {
        issues.push(issue(path, "invalid_type", "expected a non-blank string"));
    }
};
const checkSectionInput = (value, path, issues) => {
    const start = issues.length;
    const input = checkClosedObject(value, path, ["ref", "kind", "label"], ["ref", "kind"], ["ref", "kind", "label"], issues);
    if (input === undefined)
        return undefined;
    checkNonBlank(input["ref"], `${path}.ref`, issues);
    checkNonBlank(input["kind"], `${path}.kind`, issues);
    checkNonBlank(input["label"], `${path}.label`, issues);
    if (issues.length !== start)
        return undefined;
    return {
        ref: input["ref"],
        kind: input["kind"],
        ...(typeof input["label"] === "string" ? { label: input["label"] } : {}),
    };
};
const checkSectionInputs = (value, path, issues) => {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value)) {
        issues.push(issue(path, "invalid_type", "expected an array"));
        return undefined;
    }
    const inputs = [];
    value.forEach((entry, index) => {
        const checked = checkSectionInput(entry, `${path}[${index}]`, issues);
        if (checked !== undefined)
            inputs.push(checked);
    });
    return inputs;
};
const checkSectionNode = (value, path, issues) => {
    if (!isRecord(value)) {
        issues.push(issue(path, "invalid_type", "expected an object"));
        return undefined;
    }
    const kind = value["kind"];
    if (kind !== "prose" && kind !== "question" && kind !== "optionSet" && kind !== "outcome" && kind !== "amendmentTrace" && kind !== "diagram" && kind !== "image") {
        // A `table` section is the one unknown kind with a canonical carrier: an annex block of kind
        // `table` under `annexes[].blocks[]` (schemaVersion 2). The hint keeps a self-correcting author
        // to one pass instead of a schema excavation. Every other unknown kind keeps the bare message.
        // The hint normalizes case and surrounding blanks for the diagnostic only: an author who copies
        // the rule by hand (`"Table"`, `"table "`) still gets the redirect, while the refusal itself
        // stays strict on the literal value.
        const redirect = typeof kind === "string" && kind.trim().toLowerCase() === "table"
            ? "; a table is an annex block, not a section: use annexes[].blocks[] with kind \"table\" (schemaVersion: 2)"
            : "";
        issues.push(issue(`${path}.kind`, typeof kind === "undefined" ? "missing_field" : "unknown_node_kind", `unknown section kind ${typeof kind === "string" ? `"${kind}"` : " discriminant"}${redirect}`));
        return undefined;
    }
    const start = issues.length;
    switch (kind) {
        case "prose": {
            const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "markdown", "questionId", "inputs", "completionCriterion"], ["kind", "id", "targetRef", "markdown"], ["id", "targetRef", "markdown", "questionId", "completionCriterion"], issues);
            if (node === undefined)
                return undefined;
            const inputs = checkSectionInputs(node["inputs"], `${path}.inputs`, issues);
            checkNonBlank(node["completionCriterion"], `${path}.completionCriterion`, issues);
            if (issues.length !== start)
                return undefined;
            return {
                kind: "prose",
                id: node["id"],
                targetRef: node["targetRef"],
                markdown: node["markdown"],
                ...(typeof node["questionId"] === "string" ? { questionId: node["questionId"] } : {}),
                ...(inputs !== undefined ? { inputs } : {}),
                ...(typeof node["completionCriterion"] === "string" ? { completionCriterion: node["completionCriterion"] } : {}),
            };
        }
        case "question": {
            const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "question", "recommendedAnswer", "answer", "state", "context", "readingTimeMinutes", "recommendedOptionId", "inputs", "completionCriterion"], ["kind", "id", "targetRef", "question", "state"], ["id", "targetRef", "question", "recommendedAnswer", "answer", "context", "recommendedOptionId", "completionCriterion"], issues);
            if (node === undefined)
                return undefined;
            checkEnum(node["state"], `${path}.state`, ["open", "answered", "validated"], issues);
            if (node["readingTimeMinutes"] !== undefined && (typeof node["readingTimeMinutes"] !== "number" || !Number.isFinite(node["readingTimeMinutes"]))) {
                issues.push(issue(`${path}.readingTimeMinutes`, "invalid_type", "expected a finite number"));
            }
            const inputs = checkSectionInputs(node["inputs"], `${path}.inputs`, issues);
            checkNonBlank(node["completionCriterion"], `${path}.completionCriterion`, issues);
            if (issues.length !== start)
                return undefined;
            return {
                kind: "question",
                id: node["id"],
                targetRef: node["targetRef"],
                question: node["question"],
                ...(typeof node["recommendedAnswer"] === "string" ? { recommendedAnswer: node["recommendedAnswer"] } : {}),
                ...(typeof node["answer"] === "string" ? { answer: node["answer"] } : {}),
                state: node["state"],
                ...(typeof node["context"] === "string" ? { context: node["context"] } : {}),
                ...(typeof node["recommendedOptionId"] === "string" ? { recommendedOptionId: node["recommendedOptionId"] } : {}),
                ...(typeof node["readingTimeMinutes"] === "number" ? { readingTimeMinutes: node["readingTimeMinutes"] } : {}),
                ...(inputs !== undefined ? { inputs } : {}),
                ...(typeof node["completionCriterion"] === "string" ? { completionCriterion: node["completionCriterion"] } : {}),
            };
        }
        case "optionSet": {
            const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "title", "options", "questionId"], ["kind", "id", "targetRef", "options"], ["id", "targetRef", "title", "questionId"], issues);
            if (node === undefined)
                return undefined;
            const options = [];
            if (!Array.isArray(node["options"])) {
                issues.push(issue(`${path}.options`, "invalid_type", "expected an array"));
            }
            else {
                node["options"].forEach((option, index) => {
                    const checked = checkOptionNode(option, `${path}.options[${index}]`, issues);
                    if (checked !== undefined)
                        options.push(checked);
                });
            }
            if (issues.length !== start)
                return undefined;
            return {
                kind: "optionSet",
                id: node["id"],
                targetRef: node["targetRef"],
                ...(typeof node["title"] === "string" ? { title: node["title"] } : {}),
                options,
                ...(typeof node["questionId"] === "string" ? { questionId: node["questionId"] } : {}),
            };
        }
        case "outcome": {
            const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "modality", "statement", "questionId"], ["kind", "id", "targetRef", "modality", "statement"], ["id", "targetRef", "statement", "questionId"], issues);
            if (node === undefined)
                return undefined;
            checkEnum(node["modality"], `${path}.modality`, ["decision", "orientation", "amendment", "comment"], issues);
            if (issues.length !== start)
                return undefined;
            return {
                kind: "outcome",
                id: node["id"],
                targetRef: node["targetRef"],
                modality: node["modality"],
                statement: node["statement"],
                ...(typeof node["questionId"] === "string" ? { questionId: node["questionId"] } : {}),
            };
        }
        case "amendmentTrace": {
            const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "steps"], ["kind", "id", "targetRef", "steps"], ["id", "targetRef"], issues);
            if (node === undefined)
                return undefined;
            const steps = [];
            if (!Array.isArray(node["steps"])) {
                issues.push(issue(`${path}.steps`, "invalid_type", "expected an array"));
            }
            else {
                node["steps"].forEach((step, index) => {
                    const checked = checkAmendmentStep(step, `${path}.steps[${index}]`, issues);
                    if (checked !== undefined)
                        steps.push(checked);
                });
            }
            if (issues.length !== start)
                return undefined;
            return {
                kind: "amendmentTrace",
                id: node["id"],
                targetRef: node["targetRef"],
                steps,
            };
        }
        case "diagram": {
            if (Object.hasOwn(value, "diagramType")) {
                issues.push(issue(`${path}.diagramType`, "unknown_field", "diagramType was removed; remove the field and declare the diagram-core profile in scene.profileRefs"));
                return undefined;
            }
            const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "syntax", "source", "sourceRef", "renderComponent", "alt", "scene"], ["kind", "id", "targetRef", "alt"], ["id", "targetRef", "source", "sourceRef", "renderComponent", "alt"], issues);
            if (node === undefined)
                return undefined;
            checkNonBlank(node["alt"], `${path}.alt`, issues);
            const hasSource = node["source"] !== undefined;
            const hasSourceRef = node["sourceRef"] !== undefined;
            const hasSyntax = node["syntax"] !== undefined;
            const hasRenderComponent = node["renderComponent"] !== undefined;
            const hasScene = node["scene"] !== undefined;
            if (hasSource) {
                checkNonBlank(node["source"], `${path}.source`, issues);
            }
            if (hasSyntax) {
                checkEnum(node["syntax"], `${path}.syntax`, ["mermaid", "plantuml"], issues);
            }
            if (hasSourceRef && typeof node["sourceRef"] === "string" && !SOURCE_REF_PATTERN.test(node["sourceRef"])) {
                issues.push(issue(`${path}.sourceRef`, "invalid_type", "expected a URI-like <scheme>:<opaque-id> reference"));
            }
            if (hasRenderComponent && typeof node["renderComponent"] === "string" && !RENDER_COMPONENT_PATTERN.test(node["renderComponent"])) {
                issues.push(issue(`${path}.renderComponent`, "invalid_type", "expected a component identifier matching /^[A-Za-z][A-Za-z0-9-]*$/"));
            }
            // The pinned DS renderer validates the diagram-core scene.
            if (hasScene && !isRecord(node["scene"])) {
                issues.push(issue(`${path}.scene`, "invalid_type", "expected a diagram-core SemanticDocument object"));
            }
            if (!hasSource && !hasSourceRef) {
                issues.push(issue(path, "diagram_source_missing", "diagram requires either inline (syntax + source) or reference (sourceRef + renderComponent)"));
                if (hasSyntax || hasRenderComponent) {
                    issues.push(issue(path, "diagram_source_conflict", "syntax requires source and renderComponent requires sourceRef"));
                }
            }
            else if (hasSource && hasSourceRef) {
                issues.push(issue(path, "diagram_source_conflict", "diagram cannot mix inline source and reference sourceRef"));
            }
            else if (hasSource) {
                if (!hasSyntax) {
                    issues.push(issue(`${path}.syntax`, "diagram_source_conflict", "inline diagram source requires syntax"));
                }
                if (hasRenderComponent) {
                    issues.push(issue(`${path}.renderComponent`, "diagram_source_conflict", "inline diagram cannot declare renderComponent"));
                }
            }
            else {
                if (!hasRenderComponent) {
                    issues.push(issue(`${path}.renderComponent`, "diagram_source_conflict", "reference diagram sourceRef requires renderComponent"));
                }
                if (hasSyntax) {
                    issues.push(issue(`${path}.syntax`, "diagram_source_conflict", "reference diagram cannot declare syntax"));
                }
                if (hasScene) {
                    issues.push(issue(`${path}.scene`, "diagram_source_conflict", "reference diagram cannot carry an inline scene"));
                }
            }
            if (issues.length !== start)
                return undefined;
            if (hasSource) {
                return {
                    kind: "diagram",
                    id: node["id"],
                    targetRef: node["targetRef"],
                    syntax: node["syntax"],
                    source: node["source"],
                    alt: node["alt"],
                    ...(hasScene ? { scene: node["scene"] } : {}),
                };
            }
            return {
                kind: "diagram",
                id: node["id"],
                targetRef: node["targetRef"],
                sourceRef: node["sourceRef"],
                renderComponent: node["renderComponent"],
                alt: node["alt"],
            };
        }
        case "image": {
            const node = checkClosedObject(value, path, ["kind", "id", "targetRef", "sourceId", "alt", "caption", "title"], ["kind", "id", "sourceId", "alt", "caption"], ["id", "targetRef", "sourceId", "alt", "caption", "title"], issues);
            if (node === undefined)
                return undefined;
            for (const key of ["id", "targetRef", "sourceId", "alt", "caption"])
                checkNonBlank(node[key], `${path}.${key}`, issues);
            if (issues.length !== start)
                return undefined;
            // Authored shape may omit targetRef; the normalized model anchors on the section id.
            const anchor = typeof node["targetRef"] === "string" && node["targetRef"].trim() !== "" ? node["targetRef"] : node["id"];
            return { kind: "image", id: node["id"], targetRef: anchor, sourceId: node["sourceId"],
                alt: node["alt"], caption: node["caption"], ...(typeof node["title"] === "string" ? { title: node["title"] } : {}) };
        }
    }
};
const checkInteraction = (value, path, issues) => {
    const start = issues.length;
    const affordance = checkClosedObject(value, path, ["name", "targetRef", "label", "enabled"], ["name", "targetRef", "label", "enabled"], ["name", "targetRef", "label"], issues);
    if (affordance === undefined)
        return undefined;
    // The snapshot profile is read-only: an enabled affordance is never valid here.
    if (affordance["enabled"] !== false) {
        issues.push(issue(`${path}.enabled`, "enabled_action", "snapshot interactions must stay disabled (enabled:false)"));
    }
    if (issues.length !== start)
        return undefined;
    return {
        name: affordance["name"],
        targetRef: affordance["targetRef"],
        label: affordance["label"],
        enabled: false,
    };
};
const checkGlossaryEntry = (value, path, issues) => {
    const start = issues.length;
    const entry = checkClosedObject(value, path, ["term", "definition"], ["term", "definition"], ["term", "definition"], issues);
    if (entry === undefined || issues.length !== start)
        return undefined;
    return { term: entry["term"], definition: entry["definition"] };
};
/** Closed-object check for the optional dossier-level readability statement. */
const checkReadability = (value, path, issues) => {
    const start = issues.length;
    const block = checkClosedObject(value, path, ["ownerRequestQuote", "noOwnerRequest", "stakes", "stakesLevel", "readingBudgetMinutes", "glossary"], [], ["ownerRequestQuote", "stakes"], issues);
    if (block === undefined)
        return undefined;
    if (block["stakesLevel"] !== undefined) {
        checkEnum(block["stakesLevel"], `${path}.stakesLevel`, ["low", "medium", "high"], issues);
    }
    if (block["noOwnerRequest"] !== undefined && typeof block["noOwnerRequest"] !== "boolean") {
        issues.push(issue(`${path}.noOwnerRequest`, "invalid_type", "expected a boolean"));
    }
    if (block["readingBudgetMinutes"] !== undefined && (typeof block["readingBudgetMinutes"] !== "number" || !Number.isFinite(block["readingBudgetMinutes"]))) {
        issues.push(issue(`${path}.readingBudgetMinutes`, "invalid_type", "expected a finite number"));
    }
    let glossary;
    if (block["glossary"] !== undefined) {
        glossary = [];
        if (!Array.isArray(block["glossary"])) {
            issues.push(issue(`${path}.glossary`, "invalid_type", "expected an array"));
        }
        else {
            block["glossary"].forEach((entry, index) => {
                const checked = checkGlossaryEntry(entry, `${path}.glossary[${index}]`, issues);
                if (checked !== undefined)
                    glossary.push(checked);
            });
        }
    }
    if (issues.length !== start)
        return undefined;
    return {
        ...(typeof block["ownerRequestQuote"] === "string" ? { ownerRequestQuote: block["ownerRequestQuote"] } : {}),
        ...(typeof block["noOwnerRequest"] === "boolean" ? { noOwnerRequest: block["noOwnerRequest"] } : {}),
        ...(typeof block["stakes"] === "string" ? { stakes: block["stakes"] } : {}),
        ...(block["stakesLevel"] !== undefined ? { stakesLevel: block["stakesLevel"] } : {}),
        ...(typeof block["readingBudgetMinutes"] === "number" ? { readingBudgetMinutes: block["readingBudgetMinutes"] } : {}),
        ...(glossary !== undefined ? { glossary } : {}),
    };
};
/** Structural layer: closed shape check against the published schema. */
const validateLegacyStructure = (value) => {
    const issues = [];
    const doc = checkClosedObject(value, "$", [...TOP_ALLOWED], [...TOP_REQUIRED], [...TOP_STRINGS], issues);
    if (doc === undefined)
        return { ok: false, issues };
    const sections = [];
    if (!Array.isArray(doc["sections"])) {
        issues.push(issue("$.sections", "invalid_type", "expected an array"));
    }
    else {
        doc["sections"].forEach((section, index) => {
            const checked = checkSectionNode(section, `$.sections[${index}]`, issues);
            if (checked !== undefined)
                sections.push(checked);
        });
    }
    const interactions = [];
    if (!Array.isArray(doc["interactions"])) {
        issues.push(issue("$.interactions", "invalid_type", "expected an array"));
    }
    else {
        doc["interactions"].forEach((interaction, index) => {
            const checked = checkInteraction(interaction, `$.interactions[${index}]`, issues);
            if (checked !== undefined)
                interactions.push(checked);
        });
    }
    let provenance;
    const rawProvenance = checkClosedObject(doc["provenance"], "$.provenance", ["source", "readAt", "comprehensionEvidence"], ["source", "readAt"], ["source", "readAt"], issues);
    if (rawProvenance !== undefined) {
        let evidence;
        if (rawProvenance["comprehensionEvidence"] !== undefined) {
            const evidenceStart = issues.length;
            const rawEvidence = checkClosedObject(rawProvenance["comprehensionEvidence"], "$.provenance.comprehensionEvidence", ["subject", "dossierHash", "signature"], ["subject", "dossierHash"], ["subject", "dossierHash", "signature"], issues);
            if (rawEvidence !== undefined && issues.length === evidenceStart) {
                evidence = {
                    subject: rawEvidence["subject"],
                    dossierHash: rawEvidence["dossierHash"],
                    ...(typeof rawEvidence["signature"] === "string" ? { signature: rawEvidence["signature"] } : {}),
                };
            }
        }
        provenance = {
            source: rawProvenance["source"],
            readAt: rawProvenance["readAt"],
            ...(evidence !== undefined ? { comprehensionEvidence: evidence } : {}),
        };
    }
    const amendmentTrace = [];
    if (!Array.isArray(doc["amendmentTrace"])) {
        issues.push(issue("$.amendmentTrace", "invalid_type", "expected an array"));
    }
    else {
        doc["amendmentTrace"].forEach((step, index) => {
            const checked = checkAmendmentStep(step, `$.amendmentTrace[${index}]`, issues);
            if (checked !== undefined)
                amendmentTrace.push(checked);
        });
    }
    let readability;
    if (doc["readability"] !== undefined) {
        readability = checkReadability(doc["readability"], "$.readability", issues);
    }
    // Every recorded issue is a refusal: the schema is closed.
    if (issues.length > 0 || provenance === undefined || (doc["readability"] !== undefined && readability === undefined)) {
        return { ok: false, issues };
    }
    if (typeof doc["ref"] !== "string" ||
        typeof doc["subject"] !== "string" ||
        typeof doc["title"] !== "string" ||
        typeof doc["hash"] !== "string" ||
        typeof doc["cursor"] !== "string") {
        return { ok: false, issues };
    }
    return {
        ok: true,
        value: {
            ref: doc["ref"],
            subject: doc["subject"],
            title: doc["title"],
            hash: doc["hash"],
            cursor: doc["cursor"],
            sections,
            interactions,
            provenance,
            amendmentTrace,
            ...(readability !== undefined ? { readability } : {}),
        },
    };
};
/** Absence means historical v1; unknown explicit versions always refuse. */
export const validateDecisionDossierStructure = (value) => {
    if (isRecord(value) && Object.hasOwn(value, 'schemaVersion')) {
        if (value.schemaVersion !== 2)
            return { ok: false, issues: [issue('$.schemaVersion', 'unsupported_version', 'Supported explicit version: 2; omit schemaVersion for legacy v1')] };
        return checkEvidence(value, validateLegacyStructure);
    }
    return validateLegacyStructure(value);
};
const checkDecisionDossierDiagrams = (sections, issues) => {
    const firstDiagram = sections.findIndex((section) => section.kind === "diagram");
    if (firstDiagram === -1)
        return;
    if (firstDiagram !== 0 && !(firstDiagram === 1 && sections[0]?.kind === "prose")) {
        issues.push(issue(`$.sections[${firstDiagram}]`, "diagram_placement", "Place the first diagram before the first question, either as the first section or immediately after a single opening prose section."));
    }
};
/** The contract invariant's single message, shared by every surface (builder, gate, portable). */
export const MISSING_ILLUSTRATION_MESSAGE = "A Focus decision dossier needs at least one illustration; add a 'diagram' section, or in schemaVersion 2 an 'image' section referencing a valid sources[] entry or an annex 'table' block under annexes[].blocks[].";
/**
 * A table counts only when it renders: the annex table draws its <thead> and <tbody> each from the
 * block arrays, so an empty `columns` or `rows` array draws nothing at all.
 */
const renderedTable = (block) => block.kind === "table" && block.columns.length > 0 && block.rows.length > 0;
/** Only an explicit `history` opts out; every other value stays fail-closed on `authoring`. */
const isHistoryMode = (options) => options?.mode === "history";
/**
 * Contract invariant `focus.illustration-presence`: at least one diagram, valid v2 image section,
 * or rendered v2 annex table; unreferenced sources never qualify; v1 reduces to diagrams. One
 * home here, so build, check and portable validation cannot disagree.
 */
const checkDecisionDossierIllustrations = (doc, issues, options, validIds) => {
    if (hasIllustration(doc, validIds))
        return;
    // History suppresses only the absence itself; a present invalid illustration still refuses.
    if (isHistoryMode(options))
        return;
    issues.push(issue("$.sections", "missing_illustration", MISSING_ILLUSTRATION_MESSAGE));
};
const RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const hasProvenance = (origin) => {
    if (!isRecord(origin))
        return false;
    const fields = Object.hasOwn(origin, "uri") ? ["uri"] : ["repo", "revision", "path"];
    return fields.every((key) => typeof origin[key] === "string" && origin[key].trim() !== "");
};
const embeddedBytes = (source) => {
    const data = source.data;
    if (source.encoding !== "base64" || typeof data !== "string" || data === "" || /^[a-z][a-z0-9+.-]*:/i.test(data))
        return undefined;
    try {
        return decodeEvidence(data);
    }
    catch {
        return undefined;
    }
};
/** Contractual codes for one declared image source, in ruling order; empty means valid. */
const imageSourceCodes = (source) => {
    const codes = [], bytes = embeddedBytes(source), media = source.mediaType;
    if (!hasProvenance(source.origin))
        codes.push("missing_image_provenance");
    if (bytes === undefined)
        codes.push("missing_or_remote_image_data");
    else if (bytes.length > MAX_EMBEDDED_BYTES)
        codes.push("embedded_image_too_large");
    if (typeof media !== "string" || !RASTER_TYPES.has(media))
        codes.push("unsupported_image_media_type");
    else if (bytes !== undefined && bytes.length <= MAX_EMBEDDED_BYTES && imageDimensions(bytes, media) === undefined)
        codes.push("unsupported_image_media_type");
    return codes;
};
const IMAGE_MESSAGES = {
    missing_image_provenance: "carries no origin provenance (uri, or repo + revision + path)", missing_or_remote_image_data: "carries no embedded base64 bytes; a remote URI is not accepted",
    embedded_image_too_large: "exceeds the 64 KiB embedded image cap", unsupported_image_media_type: "is not a supported raster for its declared media type",
};
/** Source pass over guarded raw sources: every `image/*` source, referenced or not. */
const checkRawImageSources = (value, issues) => {
    const valid = new Set();
    if (!isRecord(value) || !Array.isArray(value.sources))
        return valid;
    value.sources.forEach((raw, index) => {
        if (!isRecord(raw) || typeof raw.mediaType !== "string" || !raw.mediaType.startsWith("image/"))
            return;
        const codes = imageSourceCodes(raw);
        if (codes.length === 0 && typeof raw.id === "string")
            valid.add(raw.id);
        for (const code of codes)
            issues.push(issue(`$.sources[${index}]`, code, `source "${String(raw.id ?? index)}" ${IMAGE_MESSAGES[code]}`));
    });
    return valid;
};
export function isValidImageSource(source) {
    return source !== undefined && imageSourceCodes(source).length === 0;
}
export function hasIllustration(doc, validIds) {
    const sources = new Map((isEvidenceDossier(doc) ? doc.sources : []).map((s) => [s.id, s]));
    const qualifies = (id) => validIds !== undefined ? validIds.has(id) : isValidImageSource(sources.get(id));
    return doc.sections.some((s) => s.kind === "diagram" || (s.kind === "image" && qualifies(s.sourceId)))
        || (isEvidenceDossier(doc) && doc.annexes.some((a) => a.blocks.some(renderedTable)));
}
/** Section refusals only: `image/*` sources are diagnosed once by the source pass above. */
const checkImageSections = (doc, issues) => {
    if (!isEvidenceDossier(doc))
        return;
    const sources = new Map(doc.sources.map((s) => [s.id, s]));
    doc.sections.forEach((section, index) => {
        if (section.kind !== "image")
            return;
        const path = `$.sections[${index}].sourceId`, source = sources.get(section.sourceId);
        if (source === undefined)
            issues.push(issue(path, "unresolved_image_source", `image section sourceId "${section.sourceId}" resolves to no entry in sources[]`));
        else if (!source.mediaType.startsWith("image/"))
            issues.push(issue(path, "unsupported_image_media_type", `source "${source.id}" has mediaType "${source.mediaType}"; an illustration admits only ${[...RASTER_TYPES].join(", ")}`));
    });
};
const checkDiagramIntents = (sections, issues) => {
    // Pre-L4 boundary (no advisory build flag): require intent immediately on any archi@2 scene
    // and strictly validate any declared intent on all scenes; flipping non-archi@2 sections to
    // requireIntent: true waits for L3–L4 (ds >= 0.22.x + template and parity-fixture migration).
    sections.forEach((section, index) => {
        if (section.kind !== "diagram")
            return;
        const intent = validateDiagramIntent(section, `$.sections[${index}]`, { requireIntent: hasArchi2Records(section) });
        if (!intent.ok)
            issues.push(...intent.issues);
    });
};
/** `focus.state1-named-pseudo-state`: a named initial/final `state@1` pseudo-state is unrenderable. */
const checkState1PseudoStates = (sections, issues) => {
    sections.forEach((section, index) => {
        if (section.kind !== "diagram")
            return;
        issues.push(...validateState1NamedPseudoStates(section, `$.sections[${index}]`));
    });
};
const validateDocumentSemantics = (doc, kind, options, validIds) => {
    const issues = [];
    const valid = validIds ?? checkRawImageSources(doc, issues);
    if (kind === "decision")
        checkDecisionDossierDiagrams(doc.sections, issues);
    checkImageSections(doc, issues);
    if (kind === "decision")
        checkDecisionDossierIllustrations(doc, issues, options, valid);
    checkDiagramIntents(doc.sections, issues);
    checkState1PseudoStates(doc.sections, issues);
    const seen = new Map();
    const registerId = (id, path) => {
        const first = seen.get(id);
        if (first !== undefined) {
            issues.push(issue(path, "duplicate_id", `node id "${id}" already used at ${first}`));
        }
        else {
            seen.set(id, path);
        }
    };
    doc.sections.forEach((section, index) => {
        const path = `$.sections[${index}]`;
        registerId(section.id, `${path}.id`);
        if (section.kind === "optionSet") {
            section.options.forEach((option, optionIndex) => {
                registerId(option.id, `${path}.options[${optionIndex}].id`);
            });
        }
    });
    // Duplicate input refs: within a single prose/question node, or across a
    // prose <-> question pair linked strictly by prose.questionId === question.id
    // (never by shared targetRef).
    const questionIds = new Set(doc.sections.filter((s) => s.kind === "question").map((q) => q.id));
    const seenInputsByQuestion = new Map();
    doc.sections.forEach((section, index) => {
        if (section.kind !== "prose" && section.kind !== "question")
            return;
        if (!section.inputs?.length)
            return;
        const path = `$.sections[${index}]`;
        const localSeen = new Map();
        const groupKey = section.kind === "question"
            ? section.id
            : section.questionId !== undefined && questionIds.has(section.questionId)
                ? section.questionId
                : undefined;
        let groupSeen = groupKey !== undefined ? seenInputsByQuestion.get(groupKey) : undefined;
        if (groupKey !== undefined && groupSeen === undefined) {
            groupSeen = new Map();
            seenInputsByQuestion.set(groupKey, groupSeen);
        }
        section.inputs.forEach((inp, inputIndex) => {
            const inputPath = `${path}.inputs[${inputIndex}].ref`;
            const prevLocal = localSeen.get(inp.ref);
            if (prevLocal !== undefined) {
                issues.push(issue(inputPath, "duplicate_input_ref", `input ref "${inp.ref}" already declared at ${prevLocal}`));
                return;
            }
            localSeen.set(inp.ref, inputPath);
            if (groupSeen !== undefined) {
                const prevGroup = groupSeen.get(inp.ref);
                if (prevGroup !== undefined) {
                    issues.push(issue(inputPath, "duplicate_input_ref", `input ref "${inp.ref}" already declared on linked section at ${prevGroup}`));
                    return;
                }
                groupSeen.set(inp.ref, inputPath);
            }
        });
    });
    // Every interaction target must resolve: the dossier ref, a section
    // id/targetRef, or a nested option id/targetRef.
    const resolvable = new Set([doc.ref]);
    for (const section of doc.sections) {
        resolvable.add(section.id);
        resolvable.add(section.targetRef);
        if (section.kind === "optionSet") {
            for (const option of section.options) {
                resolvable.add(option.id);
                resolvable.add(option.targetRef);
            }
        }
    }
    doc.interactions.forEach((interaction, index) => {
        if (!resolvable.has(interaction.targetRef)) {
            issues.push(issue(`$.interactions[${index}].targetRef`, "unresolved_target", `interaction target "${interaction.targetRef}" resolves to no node`));
        }
    });
    // The source binding selects the read backend. It is opaque (e.g. a
    // `track:<events-path>` binding): the published schema accepts any string,
    // so the validator does too — no stricter refusal without a versioned change.
    // Comprehension evidence is carried verbatim: its dossier hash must still be
    // the hash the snapshot was taken over. A mismatch is forged evidence.
    const evidence = doc.provenance.comprehensionEvidence;
    if (evidence !== undefined && evidence.dossierHash !== doc.hash) {
        issues.push(issue("$.provenance.comprehensionEvidence.dossierHash", "evidence_mismatch", "comprehension evidence does not match the snapshot hash"));
    }
    return issues;
};
/** Semantic layer on a structurally valid dossier. Empty means valid. */
export const validateDecisionDossierSemantics = (doc, options) => validateDocumentSemantics(doc, "decision", options);
/** Guarded raw section pass for the structural-refusal path: contractual codes stay first; the raw `missing_illustration` is added only when every structural refusal targets an image node, so a refused non-image node keeps its own diagnostic. */
const checkRawIllustration = (value, issues, valid, kind, structural, options) => {
    if (!isRecord(value) || value.schemaVersion !== 2 || !Array.isArray(value.sections))
        return;
    const media = new Map((Array.isArray(value.sources) ? value.sources : []).filter(isRecord)
        .filter((s) => typeof s.id === "string").map((s) => [s.id, s.mediaType]));
    let illustrated = false;
    value.sections.forEach((raw, index) => {
        if (!isRecord(raw))
            return;
        if (raw.kind === "diagram")
            illustrated = true;
        if (raw.kind !== "image" || typeof raw.sourceId !== "string")
            return;
        const path = `$.sections[${index}].sourceId`, declared = media.get(raw.sourceId);
        if (declared === undefined)
            issues.push(issue(path, "unresolved_image_source", `image section sourceId "${raw.sourceId}" resolves to no entry in sources[]`));
        else if (typeof declared !== "string" || !declared.startsWith("image/"))
            issues.push(issue(path, "unsupported_image_media_type", `source "${raw.sourceId}" is not an image source`));
        else if (valid.has(raw.sourceId))
            illustrated = true;
    });
    const table = Array.isArray(value.annexes) && value.annexes.some((a) => isRecord(a) && Array.isArray(a.blocks)
        && a.blocks.some((b) => isRecord(b) && b.kind === "table" && Array.isArray(b.columns) && b.columns.length > 0 && Array.isArray(b.rows) && b.rows.length > 0));
    const targetsImage = (path) => {
        const hit = /^\$\.(sources|sections)\[(\d+)\]/.exec(path), raw = hit === null ? undefined
            : (hit[1] === "sources" ? (Array.isArray(value.sources) ? value.sources : []) : value.sections)[Number(hit[2])];
        return hit !== null && isRecord(raw) && (hit[1] === "sources" ? typeof raw.mediaType === "string" && raw.mediaType.startsWith("image/") : raw.kind === "image");
    };
    if (kind === "decision" && !illustrated && !table && !isHistoryMode(options) && structural.every((entry) => targetsImage(entry.path)))
        issues.push(issue("$.sections", "missing_illustration", MISSING_ILLUSTRATION_MESSAGE));
};
const validateDocument = (value, kind, options) => {
    const sourceIssues = [];
    const valid = checkRawImageSources(value, sourceIssues);
    const structural = validateDecisionDossierStructure(value);
    if (!structural.ok) {
        const issues = [...sourceIssues];
        checkRawIllustration(value, issues, valid, kind, structural.issues, options);
        return { ok: false, issues: issues.length > 0 ? [...issues, ...structural.issues] : structural.issues };
    }
    const all = [...sourceIssues, ...validateDocumentSemantics(structural.value, kind, options, valid)];
    return all.length > 0 ? { ok: false, issues: all } : structural;
};
/** Full validation: structure first, then semantics. `mode` defaults to `authoring`. */
export const validateDecisionDossierDocument = (value, options) => validateDocument(value, "decision", options);
/** Parse or throw {@link DecisionDossierValidationError}. */
export const assertDecisionDossierDocument = (value) => {
    const result = validateDecisionDossierDocument(value);
    if (!result.ok)
        throw new DecisionDossierValidationError(result.issues);
    return result.value;
};
/** Presentation requires the backward-compatible structure AND the readability gate. */
export const validateDecisionDossierForPresentation = (value, options) => {
    const result = validateDecisionDossierDocument(value, options);
    if (!result.ok)
        return result;
    const issues = validateDecisionDossierReadability(result.value, options);
    return issues.length > 0 ? { ok: false, issues } : result;
};
/** Refuse before any presentation or host rendering hook runs. */
export const assertDecisionDossierForPresentation = (value, options) => {
    const result = validateDecisionDossierForPresentation(value, options);
    if (!result.ok)
        throw new DecisionDossierValidationError(result.issues);
    return result.value;
};
/** A separate schema identity: the four published decision schemas remain frozen. */
export const REPORT_SCHEMA_ID = 'urn:sentropic:focus:ReportDocument:1.0.0';
/** Explicit dispatch; legacy decision APIs deliberately remain decision-only (including N3). */
export const validateFocusDocument = (value, options) => {
    if (!isRecord(value) || value.kind !== 'report')
        return validateDecisionDossierDocument(value, options);
    if (value.schemaVersion !== 2)
        return { ok: false, issues: [issue('$.schemaVersion', 'unsupported_version', 'Reports require the evidence envelope schemaVersion: 2.')] };
    const { kind: _kind, ...base } = value;
    const result = validateDocument(base, "report", options);
    if (!result.ok)
        return result;
    const issues = [];
    result.value.sections.forEach((section, i) => {
        if (!['prose', 'diagram', 'amendmentTrace'].includes(section.kind) || 'questionId' in section) {
            issues.push(issue('$.sections[' + i + ']', 'report_decision_content', 'Reports cannot contain questions, choices, outcomes or question references.'));
        }
    });
    if (result.value.interactions.length)
        issues.push(issue('$.interactions', 'report_interactions', 'Reports have no decision interactions.'));
    if (issues.length)
        return { ok: false, issues };
    return { ok: true, value: { ...result.value, kind: 'report' } };
};
export const assertFocusDocument = (value) => {
    const result = validateFocusDocument(value);
    if (!result.ok)
        throw new DecisionDossierValidationError(result.issues);
    return result.value;
};
export const validateFocusForPresentation = (value, options) => {
    const result = validateFocusDocument(value, options);
    if (!result.ok)
        return result;
    const issues = validateDecisionDossierReadability(result.value, options);
    return issues.length ? { ok: false, issues } : result;
};
export const assertFocusForPresentation = (value, options) => {
    const result = validateFocusForPresentation(value, options);
    if (!result.ok)
        throw new DecisionDossierValidationError(result.issues);
    return result.value;
};
