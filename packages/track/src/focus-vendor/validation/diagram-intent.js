import { canonicalJson } from "../editing/digest.js";
export const DIAGRAM_INTENT_NAMESPACE = "sentropic:diagram-intent";
export const DIAGRAM_INTENT_CONTRACT = "engram-diagram-intents-1";
const REPO_KEY_RE = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)?$/;
const PAYLOAD_KEYS = new Set(["contract", "purpose", "justification", "subjectRepos"]);
export const DIAGRAM_INTENTS = {
    "architecture-components": { kind: "architecture", viewKind: "component", allowedProfiles: ["archi@2", "generic@2"] },
    "architecture-mixed-erd": { kind: "architecture", viewKind: "component", allowedProfiles: ["archi@2", "erd@1", "archi2-erd-bridge@1", "generic@2"] },
    "architecture-deployment": { kind: "architecture", viewKind: "deployment", allowedProfiles: ["archi@2", "generic@2"] },
    "process-flow": { kind: "non-architecture", viewKind: null, allowedProfiles: ["generic@2", "bpmn@2"] },
    "actor-sequence": { kind: "non-architecture", viewKind: null, allowedProfiles: ["sequence@1"] },
    "state-lifecycle": { kind: "non-architecture", viewKind: null, allowedProfiles: ["state@1"] },
    "data-model": { kind: "non-architecture", viewKind: null, allowedProfiles: ["erd@1"] },
    "data-pipeline": { kind: "non-architecture", viewKind: null, allowedProfiles: ["dataflow@1"] },
};
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (path, message) => ({ ok: false, issues: [{ path, code: "archi_intent_invalid", message }] });
const passEmpty = { ok: true, intent: null, viewKind: null, isArchitecture: false };
export const fnv1a64Hex = (input) => {
    let h = 0xcbf29ce484222325n;
    for (const b of new TextEncoder().encode(input))
        h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
    return `fnv1a64:${h.toString(16).padStart(16, "0")}`;
};
const recordBags = (scene) => [scene.entities, scene.relations, scene.ports];
const hasProfile = (scene, profile) => (Array.isArray(scene.profileRefs) && scene.profileRefs.includes(profile)) ||
    recordBags(scene).some((bag) => isObj(bag) && Object.values(bag).some((record) => isObj(record) && record.profile === profile));
const EXPLICIT_FLOWCHART_PROFILES = new Set([
    "generic@1", "generic@2", "archimate@2", "archi@2", "sequence@1", "state@1", "erd@1", "dataflow@1", "bpmn@2",
]);
function isMermaidFlowchart(section) {
    if (section.syntax !== "mermaid")
        return false;
    const source = section.source?.trim() ?? "";
    const isFlowchart = (text) => /^(?:flowchart|graph)\b/i.test(text.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("%%")) ?? "");
    // The DS only skips lines that start with "%%", so a multi-line directive must not hide the header it reads.
    return isFlowchart(source) || isFlowchart(source
        .replace(/^---[^\S\n]*\n[\s\S]*?\n---[^\S\n]*(?:\n|$)/, "")
        .replace(/%%\{[\s\S]*?\}%%/g, ""));
}
/** The DS lowers untyped Mermaid to process@1 or to generic@1 with its legacy flowchart flag. */
export function refuseLegacyWorkflow(section, path) {
    const scene = section.scene;
    const profiles = new Set(Array.isArray(scene?.profileRefs) ? scene.profileRefs : []);
    if (scene) {
        for (const bag of recordBags(scene)) {
            if (!isObj(bag))
                continue;
            for (const record of Object.values(bag))
                if (isObj(record))
                    profiles.add(record.profile);
        }
    }
    const explicitProfile = [...profiles].some((profile) => typeof profile === "string" &&
        EXPLICIT_FLOWCHART_PROFILES.has(profile) && !(scene?.flowchart === true && profile === "generic@1"));
    if (!profiles.has("process@1") && (explicitProfile || (scene?.flowchart !== true && !isMermaidFlowchart(section))))
        return;
    return {
        path,
        code: "diagram-workflow-profile-refused",
        message: `Diagram "${section.id}": the step workflow drawing (process@1) is no longer accepted. Use the atlas presentation: a generic@2 scene with sentropic:diagram-presentation@2.`,
    };
}
const hasDisallowedSceneProfile = (scene, allowed) => {
    const refs = Array.isArray(scene.profileRefs) ? scene.profileRefs : [];
    if (refs.length === 0 || refs.some((p) => typeof p !== "string" || !allowed.includes(p)))
        return true;
    return recordBags(scene).some((bag) => isObj(bag) && Object.values(bag).some((r) => !isObj(r) || typeof r.profile !== "string" || !allowed.includes(r.profile)));
};
export const hasArchi2Records = (section) => isObj(section.scene) && hasProfile(section.scene, "archi@2");
/** Diagnostic code of the `state@1` named-pseudo-state refusal (ruling named-pseudo-state). */
export const FOCUS_STATE1_NAMED_PSEUDO_STATE = "FOCUS_STATE1_NAMED_PSEUDO_STATE";
/** The two lifecycle pseudo-states the DS draws as unlabeled dots. */
const PSEUDO_STATE_KINDS = ["initial", "final"];
/** A diagram-core text/enum attribute as authored, or undefined when it carries no text. */
const attributeText = (attribute) => {
    if (!isObj(attribute))
        return undefined;
    const value = attribute.value;
    return typeof value === "string" ? value : undefined;
};
/**
 * `state@1` contract trap (architect ruling named-pseudo-state, verdict (a)): `initial` and `final`
 * are lifecycle pseudo-states rendered as unlabeled dots. An entity of such a kind carrying a
 * non-empty (trimmed) `name` or `label` therefore renders without its authored domain state — the
 * decision dossier silently loses a business state. Refuse it here, at the shared schema boundary,
 * so the h2a dossier build fails closed upstream and direct scene producers stay guarded, keeping
 * DS a pure renderer. `{label}` echoes the trimmed authored text, `{kind}` the pseudo-state kind.
 */
export const validateState1NamedPseudoStates = (section, path) => {
    if (!isObj(section.scene) || !isObj(section.scene.entities))
        return [];
    const refs = Array.isArray(section.scene.profileRefs) ? section.scene.profileRefs : [];
    const entityProfiles = isObj(section.scene.entities)
        ? Object.values(section.scene.entities).map((entity) => (isObj(entity) ? entity.profile : undefined))
        : [];
    if (!refs.includes("state@1") && !entityProfiles.includes("state@1"))
        return [];
    const issues = [];
    for (const [entityId, entity] of Object.entries(section.scene.entities)) {
        if (!isObj(entity) || entity.profile !== "state@1")
            continue;
        const attributes = isObj(entity.attributes) ? entity.attributes : {};
        const kind = attributeText(attributes.kind);
        if (kind === undefined || !PSEUDO_STATE_KINDS.includes(kind))
            continue;
        const id = typeof entity.id === "string" ? entity.id : entityId;
        for (const field of ["name", "label"]) {
            const authored = attributeText(attributes[field])?.trim();
            if (authored === undefined || authored.length === 0)
                continue;
            issues.push({
                path,
                code: FOCUS_STATE1_NAMED_PSEUDO_STATE,
                message: `state@1 entity "${id}" of kind "${kind}" cannot carry name/label "${authored}": initial and final pseudo-states render as unlabeled dots. Model "${authored}" as a regular state connected to an unlabeled "${kind}" pseudo-state.`,
            });
        }
    }
    return issues;
};
export const validateDiagramIntent = (section, path, options = {}) => {
    const req = options.requireIntent ?? true;
    let raw = null;
    let intentPath = `${path}.scene.extensions`;
    if (section.scene !== undefined) {
        const matches = (Array.isArray(section.scene.extensions) ? section.scene.extensions : []).filter((e) => isObj(e) && e.namespace === DIAGRAM_INTENT_NAMESPACE);
        if (matches.length > 1)
            return fail(intentPath, "Duplicate sentropic:diagram-intent extension.");
        if (matches.length === 0)
            return req ? fail(intentPath, "Missing sentropic:diagram-intent@1 extension.") : passEmpty;
        const ext = matches[0];
        if (ext.schemaVersion !== "1" || !isObj(ext.scope) || Object.keys(ext.scope).length !== 1 || ext.scope.kind !== "document" || typeof ext.source !== "string" || typeof ext.contentHash !== "string")
            return fail(intentPath, "Invalid sentropic:diagram-intent@1 envelope.");
        if (fnv1a64Hex(ext.source) !== ext.contentHash)
            return fail(intentPath, "sentropic:diagram-intent@1 contentHash mismatch.");
        raw = ext.source;
    }
    else if (section.syntax === "mermaid" && typeof section.source === "string") {
        intentPath = `${path}.source`;
        const m = (section.source.split(/\r?\n/, 1)[0] ?? "").match(/^%%\s*sentropic:diagram-intent\s+(.+)$/);
        if (!m)
            return req ? fail(intentPath, "Missing sentropic:diagram-intent header comment on line 1.") : passEmpty;
        raw = m[1].trim();
    }
    else
        return req ? fail(path, "Missing sentropic:diagram-intent@1 declaration.") : passEmpty;
    let parsed;
    try {
        parsed = JSON.parse(raw);
        if (canonicalJson(parsed) !== raw)
            return fail(intentPath, "sentropic:diagram-intent@1 source is not RFC 8785 JCS canonical.");
    }
    catch {
        return fail(intentPath, "sentropic:diagram-intent@1 source is not valid JCS JSON.");
    }
    if (!isObj(parsed) || Object.keys(parsed).some((k) => !PAYLOAD_KEYS.has(k)))
        return fail(intentPath, "Invalid sentropic:diagram-intent@1 payload keys.");
    const { contract, purpose, justification, subjectRepos } = parsed;
    if (contract !== DIAGRAM_INTENT_CONTRACT || typeof purpose !== "string" || !Object.hasOwn(DIAGRAM_INTENTS, purpose))
        return fail(intentPath, "Unknown diagram intent contract or purpose.");
    if (typeof justification !== "string" || justification.normalize("NFC") !== justification || justification.trim().length < 10 || justification.trim().length > 200)
        return fail(intentPath, "Diagram intent justification must be 10..200 NFC chars.");
    if (subjectRepos !== undefined && (!Array.isArray(subjectRepos) || subjectRepos.some((r) => typeof r !== "string" || r.normalize("NFC") !== r || r.length > 80 || !REPO_KEY_RE.test(r))))
        return fail(intentPath, "Invalid subjectRepos in diagram intent.");
    const spec = DIAGRAM_INTENTS[purpose];
    if (spec.kind === "architecture") {
        if (!isObj(section.scene))
            return fail(path, `Architecture intent "${purpose}" requires an embedded archi@2 scene.`);
        const refs = Array.isArray(section.scene.profileRefs) ? section.scene.profileRefs : [];
        const hasArchiEntity = isObj(section.scene.entities) && Object.values(section.scene.entities).some((r) => isObj(r) && r.profile === "archi@2");
        if (!refs.includes("archi@2") || !hasArchiEntity || hasDisallowedSceneProfile(section.scene, spec.allowedProfiles)) {
            return fail(`${path}.scene`, `Architecture intent "${purpose}" requires archi@2 and forbids disallowed profiles.`);
        }
    }
    else if (isObj(section.scene)) {
        // A historical intent may describe the legacy drawing already present in a published dossier.
        const allowedProfiles = purpose === "process-flow" && options.mode === "history" && hasProfile(section.scene, "process@1")
            ? ["process@1", "bpmn@2"] : spec.allowedProfiles;
        if (hasDisallowedSceneProfile(section.scene, allowedProfiles) || hasArchi2Records(section)) {
            return fail(`${path}.scene`, `Non-architecture intent "${purpose}" forbids disallowed profiles and archi@2 records.`);
        }
    }
    return { ok: true, intent: parsed, viewKind: spec.viewKind, isArchitecture: spec.kind === "architecture" };
};
