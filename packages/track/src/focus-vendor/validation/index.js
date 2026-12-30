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
import { admitApprovedSnapshot, buildValidationCtx, checkComponentBudgets, validateComponentProps } from './component-props.js';
import { hasArchi2Records, refuseLegacyWorkflow, validateDiagramIntent, validateState1NamedPseudoStates } from "./diagram-intent.js";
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
/** Explicit v2.1 decision dossier schema ID. */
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
const checkSectionNode = (value, path, issues, onComponent) => {
    if (!isRecord(value)) {
        issues.push(issue(path, "invalid_type", "expected an object"));
        return undefined;
    }
    const kind = value["kind"];
    if (kind === "component" && onComponent)
        return onComponent(value, path, issues);
    if (kind !== "prose" && kind !== "question" && kind !== "optionSet" && kind !== "outcome" && kind !== "amendmentTrace" && kind !== "diagram") {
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
const validateLegacyStructure = (value, onComponent) => {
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
            const checked = checkSectionNode(section, `$.sections[${index}]`, issues, onComponent);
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
export const COMPONENT_MAX_DEPTH = 8, COMPONENT_MAX_NODES = 512, COMPONENT_BUDGETS = { maxDepth: 8, maxNodes: 512, maxJsonNodes: 1_000_000, maxPropsDepth: 8, maxPropsBytes: 262_144, maxDataItems: 1_000, maxSlotChildren: 64, maxSlotText: 4_096, maxInstantiatedChecks: 65_536 };
const COMP_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/, SNAP_ID = /^[a-z][a-z0-9-]{0,62}(?:\.[a-z][a-z0-9-]{0,62})*$/, resolveComponentId = (ref) => COMP_NAME.test(ref) ? ref : ref.startsWith('ui://sentropic/components/') && COMP_NAME.test(ref.slice(26)) ? ref.slice(26) : undefined;
export const collectComponentAnchors = (section, path, out = []) => (out.push({ id: section.id, family: 'section', kind: `component:${resolveComponentId(section.component) ?? section.component}`, path: `${path}.id` }), section.slots && Object.entries(section.slots).forEach(([slot, items]) => items.forEach((c, i) => typeof c !== 'string' && c.kind === 'component' && collectComponentAnchors(c, `${path}.slots.${slot}[${i}]`, out))), out);
const checkComponentSection = (value, path, contracts, ctx, out) => {
    const n = out.length, node = checkClosedObject(value, path, ['kind', 'id', 'component', 'contractDigest', 'props', 'slots', 'caption', 'alt', 'accessibleName'], ['kind', 'id', 'component', 'contractDigest', 'props'], ['id', 'component', 'contractDigest', 'caption', 'alt', 'accessibleName'], out);
    if (!node)
        return undefined;
    if (typeof node.id === 'string' && !COMP_NAME.test(node.id))
        out.push(issue(`${path}.id`, 'SECTION_ID_INVALID', 'id must match Name grammar'));
    const cid = typeof node.component === 'string' ? resolveComponentId(node.component) : undefined, contract = cid ? contracts.get(cid) : undefined;
    typeof node.component === 'string' && !cid ? out.push(issue(`${path}.component`, 'COMPONENT_RESOURCE_ID_INVALID', 'invalid component reference'))
        : cid && !contract ? out.push(issue(`${path}.component`, 'COMPONENT_UNKNOWN', `unknown component "${cid}"`))
            : contract?.status === 'needs-work' ? out.push(issue(`${path}.component`, 'COMPONENT_INELIGIBLE', `ineligible component "${cid}"`))
                : contract && (typeof node.contractDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(node.contractDigest) || node.contractDigest !== contract.contractDigest) && out.push(issue(`${path}.contractDigest`, 'COMPONENT_CONTRACT_MISMATCH', `expected ${contract.contractDigest} for ${contract.id}`));
    const props = checkClosedObject(node.props, `${path}.props`, ['values', 'state', 'on'], ['values'], [], out);
    props && ['values', 'state', 'on'].forEach(k => props[k] !== undefined && !isRecord(props[k]) && out.push(issue(`${path}.props.${k}`, 'invalid_type', 'expected an object')));
    if (contract && contract.status !== 'needs-work' && node.contractDigest === contract.contractDigest && props)
        validateComponentProps(node, path, contract, ctx, out);
    node.slots !== undefined && !isRecord(node.slots) ? out.push(issue(`${path}.slots`, 'invalid_type', 'expected an object'))
        : isRecord(node.slots) && Object.keys(node.slots).sort().forEach((name) => {
            const list = node.slots[name], sp = `${path}.slots.${name}`, decl = contract?.slots?.find(s => s.name === name);
            if (contract && !decl)
                out.push(issue(sp, 'COMPONENT_SLOT_UNKNOWN', `undeclared slot "${name}"`));
            Array.isArray(list) ? list.forEach((c, i) => typeof c === 'string' ? ([...c].length > COMPONENT_BUDGETS.maxSlotText && out.push(issue(`${sp}[${i}]`, 'LIMIT_SLOT_TEXT', 'slot text exceeds 4096 characters')), decl && !decl.text && out.push(issue(`${sp}[${i}]`, 'COMPONENT_SLOT_TEXT_FORBIDDEN', `slot "${name}" forbids text`)))
                : !isRecord(c) ? out.push(issue(`${sp}[${i}]`, 'invalid_type', 'expected component object or string'))
                    : c.kind === 'component' ? (checkComponentSection(c, `${sp}[${i}]`, contracts, ctx, out), decl?.children && typeof c.component === 'string' && resolveComponentId(c.component) && contracts.has(resolveComponentId(c.component)) && !decl.children.includes(resolveComponentId(c.component)) && out.push(issue(`${sp}[${i}].component`, 'COMPONENT_SLOT_CHILD_UNKNOWN', `slot "${name}" forbids child`)))
                        : out.push(issue(`${sp}[${i}].kind`, 'SECTION_KIND_INVALID', 'expected "component" or plain string'))) : out.push(issue(sp, 'invalid_type', 'expected an array'));
        });
    contract?.slots && (node.slots === undefined || isRecord(node.slots)) && contract.slots.forEach(d => ((raw) => (raw === undefined || Array.isArray(raw)) && ((cnt) => ((d.min !== undefined && cnt < d.min) || (d.max !== undefined && cnt > d.max)) && out.push(issue(`${path}.slots.${d.name}`, 'COMPONENT_SLOT_CARDINALITY', `slot "${d.name}" cardinality ${cnt} outside [${d.min ?? 0},${d.max ?? 'inf'}]`)))(raw ? raw.length : 0))(isRecord(node.slots) && Object.hasOwn(node.slots, d.name) ? node.slots[d.name] : undefined));
    return out.length === n ? node : undefined;
};
const validateV21Structure = (value, options) => {
    const issues = [], { contractSnapshot: rawSnap, ...rest } = value, approved = options?.contractSnapshot, contracts = new Map((approved?.contracts ?? []).map(c => [c.id, c])), hasComp = Array.isArray(rest.sections) && rest.sections.some(s => isRecord(s) && s.kind === 'component');
    const snap = rawSnap !== undefined ? checkClosedObject(rawSnap, '$.contractSnapshot', ['id', 'version', 'digest'], ['id', 'version', 'digest'], ['id', 'version', 'digest'], issues) : undefined;
    if ((hasComp && rawSnap === undefined) || (snap && !issues.length && (snap.id.length > 128 || !SNAP_ID.test(snap.id) || !snap.version.trim() || !/^sha256:[0-9a-f]{64}$/.test(snap.digest) || (approved && (snap.id !== approved.id || snap.version !== approved.version || snap.digest !== approved.snapshotDigest)))))
        issues.push(issue('$.contractSnapshot', 'SNAPSHOT_REF_MISMATCH', 'missing, invalid or mismatched contractSnapshot'));
    if (!issues.length && approved && (hasComp || rawSnap !== undefined))
        admitApprovedSnapshot(approved.contracts, issues);
    if (Array.isArray(rest.sections)) {
        const stack = rest.sections.map((node, i) => ({ node, path: `$.sections[${i}]`, depth: 1 })).filter(e => isRecord(e.node) && e.node.kind === 'component').reverse(), bState = { json: 0, checks: 0, bytes: 0 };
        for (let n = 0, cur = stack.pop(); cur; cur = stack.pop())
            if (++n > COMPONENT_MAX_NODES)
                return { ok: false, issues: [...issues, issue(cur.path, 'LIMIT_NODES', 'component tree exceeds 512 nodes')] };
            else if (typeof cur.node === 'string')
                [...cur.node].length > COMPONENT_BUDGETS.maxSlotText && issues.push(issue(cur.path, 'LIMIT_SLOT_TEXT', 'slot text exceeds 4096 characters'));
            else if (isRecord(cur.node) && cur.node.kind === 'component')
                cur.depth > COMPONENT_MAX_DEPTH ? issues.push(issue(cur.path, 'LIMIT_SECTION_DEPTH', 'component nesting depth exceeds 8'))
                    : (checkComponentBudgets(cur.node, cur.path, typeof cur.node.component === 'string' && resolveComponentId(cur.node.component) ? contracts.get(resolveComponentId(cur.node.component)) : undefined, bState, issues),
                        isRecord(cur.node.slots) && Object.entries(cur.node.slots).reverse().forEach(([slot, items]) => Array.isArray(items) && (items.length > COMPONENT_BUDGETS.maxSlotChildren ? issues.push(issue(`${cur.path}.slots.${slot}`, 'LIMIT_CHILDREN_PER_SLOT', 'slot exceeds 64 children')) : items.slice().reverse().forEach((c, k) => stack.push({ node: c, path: `${cur.path}.slots.${slot}[${items.length - 1 - k}]`, depth: isRecord(c) && c.kind === 'component' ? cur.depth + 1 : cur.depth })))));
        if (!issues.length)
            rest.sections.forEach((s, i) => isRecord(s) && s.kind === 'diagram' && Object.hasOwn(s, 'scene') && issues.push(issue(`$.sections[${i}].scene`, 'unsupported_scene', 'v2.1 diagrams require inline source or a source reference without an embedded scene.')));
    }
    if (issues.length)
        return { ok: false, issues };
    const ctx = buildValidationCtx(options?.assetInventory, rest);
    const result = checkEvidence(rest, (base) => validateLegacyStructure(base, (v, p, out) => checkComponentSection(v, p, contracts, ctx, out)));
    return result.ok ? { ok: true, value: { ...result.value, schemaVersion: 2.1, ...(snap ? { contractSnapshot: snap } : {}) } } : result;
};
/** Absence means historical v1; unknown explicit versions always refuse. */
export const validateDecisionDossierStructure = (value, options) => {
    if (isRecord(value) && Object.hasOwn(value, 'schemaVersion')) {
        if (value.schemaVersion === 2.1)
            return validateV21Structure(value, options);
        if (value.schemaVersion !== 2)
            return { ok: false, issues: [issue('$.schemaVersion', 'unsupported_version', 'Supported explicit versions: 2 and 2.1; omit schemaVersion for legacy v1')] };
        return checkEvidence(value, validateLegacyStructure);
    }
    return validateLegacyStructure(value);
};
const checkDiagramIntents = (sections, issues, mode) => {
    // Pre-L4 boundary (no advisory build flag): require intent immediately on any archi@2 scene
    // and strictly validate any declared intent on all scenes; flipping non-archi@2 sections to
    // requireIntent: true waits for L3–L4 (ds >= 0.22.x + template and parity-fixture migration).
    sections.forEach((section, index) => {
        if (section.kind !== "diagram")
            return;
        const path = `$.sections[${index}]`;
        const workflow = mode === "authoring" ? refuseLegacyWorkflow(section, path) : undefined;
        if (workflow) {
            issues.push(workflow);
            return;
        }
        const intent = validateDiagramIntent(section, path, { requireIntent: hasArchi2Records(section), mode });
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
const validateDocumentSemantics = (doc, mode = "history") => {
    const issues = [];
    checkDiagramIntents(doc.sections, issues, mode);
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
        if (section.kind === "component")
            return collectComponentAnchors(section, path).forEach(a => registerId(a.id, a.path));
        registerId(section.id, `${path}.id`);
        if (section.kind === "optionSet") {
            section.options.forEach((option, optionIndex) => {
                registerId(option.id, `${path}.options[${optionIndex}].id`);
            });
        }
    });
    if ("schemaVersion" in doc && doc.schemaVersion === 2.1 && issues.some((entry) => entry.code === "duplicate_id"))
        return issues;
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
        section.kind === "component" ? collectComponentAnchors(section, "$").forEach(a => resolvable.add(a.id)) : (resolvable.add(section.id), resolvable.add(section.targetRef));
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
export const validateDecisionDossierSemantics = (doc, options) => validateDocumentSemantics(doc, options?.mode);
const validateDocument = (value, options) => {
    const structural = validateDecisionDossierStructure(value, options);
    if (!structural.ok)
        return structural;
    const semantic = validateDocumentSemantics(structural.value, options?.mode);
    if (semantic.length > 0)
        return { ok: false, issues: semantic };
    return structural;
};
/** Full validation: structure first, then semantics. */
export const validateDecisionDossierDocument = (value, options) => validateDocument(value, options);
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
    const result = validateDocument(base, { mode: options?.mode });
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
