import { canonicalJson } from "../editing/digest.js";
import type { DiagramNode } from "../model.js";
import type { ValidationIssue } from "./index.js";

export const DIAGRAM_INTENT_NAMESPACE = "sentropic:diagram-intent";
export const DIAGRAM_INTENT_CONTRACT = "engram-diagram-intents-1";
const REPO_KEY_RE = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)?$/;
const PAYLOAD_KEYS = new Set(["contract", "purpose", "justification", "subjectRepos"]);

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
export const ARCHI2_REFUSED_ENTITY_TYPES = [
  "application-event", "application-function", "application-interaction", "application-process", "application-service",
  "business-event", "business-function", "business-interaction", "business-process", "business-service",
  "capability", "course-of-action", "implementation-event",
  "technology-event", "technology-function", "technology-interaction", "technology-process", "technology-service",
  "value-stream", "work-package",
] as const;

const REFUSED_ENTITY_TYPES: Readonly<Record<string, readonly string[]>> = { "archimate@2": ARCHI2_REFUSED_ENTITY_TYPES, "generic@2": [] };
/**
 * Step/process relation classes: a process step is an arrow, never a box either.
 * `archimate@2` `flow` is deliberately absent: it is the data/information transfer
 * arrow, the one arrow an architecture diagram is expected to draw.
 */
const REFUSED_RELATION_TYPES = new Set(["triggering", "stepflow", "invokes", "triggers", "flow-sequence"]);
/** `generic@2` entity types that stay admitted in an architecture view: legend furniture, not components. */
const ARCHI_VIEW_EXTRA_ENTITY_TYPES = new Set(["generic@2:legend", "generic@2:legend-key"]);
/** Typed profiles admitted in an architecture view; `generic@2` is refused there (one entity per box must be typed). */
const ARCHI_VIEW_PROFILES = ["archimate@2", "archi@2"];

/** RFC 6901 JSON Pointer segment escaping, rendered inside a JSON-path bracket. */
const pointerSegment = (segment: string): string => `["${segment.replace(/~/g, "~0").replace(/\//g, "~1").replace(/"/g, '\\"')}"]`;

export const DIAGRAM_INTENTS = {
  "architecture-components": { kind: "architecture", viewKind: "component", allowedProfiles: ["archi@2", "archimate@2"] },
  "architecture-mixed-erd": { kind: "architecture", viewKind: "component", allowedProfiles: ["archi@2", "archimate@2", "erd@1", "archi2-erd-bridge@1"] },
  "architecture-deployment": { kind: "architecture", viewKind: "deployment", allowedProfiles: ["archi@2", "archimate@2"] },
  "process-flow": { kind: "non-architecture", viewKind: null, allowedProfiles: ["process@1", "bpmn@2"] },
  "actor-sequence": { kind: "non-architecture", viewKind: null, allowedProfiles: ["sequence@1"] },
  "state-lifecycle": { kind: "non-architecture", viewKind: null, allowedProfiles: ["state@1"] },
  "data-model": { kind: "non-architecture", viewKind: null, allowedProfiles: ["erd@1"] },
  "data-pipeline": { kind: "non-architecture", viewKind: null, allowedProfiles: ["dataflow@1"] },
} as const;

export type DiagramPurpose = keyof typeof DIAGRAM_INTENTS;
export type DiagramIntentPayload = { contract: typeof DIAGRAM_INTENT_CONTRACT; purpose: DiagramPurpose; justification: string; subjectRepos?: readonly string[] };
export type DiagramIntentResult =
  | { readonly ok: true; readonly intent: DiagramIntentPayload | null; readonly viewKind: "component" | "deployment" | null; readonly isArchitecture: boolean }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (path: string, message: string): DiagramIntentResult => ({ ok: false, issues: [{ path, code: "archi_intent_invalid", message }] });

export const DIAGRAM_INTENT_HELP =
  "Every diagram section must declare sentropic:diagram-intent@1 (contract \"engram-diagram-intents-1\") with a purpose that states what the figure is: " +
  "\"process-flow\" for a business process or workflow, \"architecture-components\" for application components (\"architecture-deployment\" for deployment, \"architecture-mixed-erd\" for components plus data), " +
  "\"actor-sequence\", \"state-lifecycle\", \"data-model\" or \"data-pipeline\" for the other families, plus a 10..200 character \"justification\".";

const missingIntentMessage = (where: string): string =>
  `Missing sentropic:diagram-intent@1 ${where}: declare the figure purpose before anything else. ${DIAGRAM_INTENT_HELP}`;
const passEmpty: DiagramIntentResult = { ok: true, intent: null, viewKind: null, isArchitecture: false };

export const fnv1a64Hex = (input: string): string => {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(input)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return `fnv1a64:${h.toString(16).padStart(16, "0")}`;
};

const recordBags = (scene: Record<string, unknown>): readonly unknown[] => [scene.entities, scene.relations, scene.ports];
const hasDisallowedSceneProfile = (scene: Record<string, unknown>, allowed: readonly string[]): boolean => {
  const refs = Array.isArray(scene.profileRefs) ? scene.profileRefs : [];
  if (refs.length === 0 || refs.some((p) => typeof p !== "string" || !allowed.includes(p))) return true;
  return recordBags(scene).some((bag) => isObj(bag) && Object.values(bag).some((r) => !isObj(r) || typeof r.profile !== "string" || !allowed.includes(r.profile)));
};

/**
 * Architecture view profile gate: the scene must declare, and every box and arrow
 * must carry, a typed architecture profile (`archimate@2` or `archi@2`).
 * `generic@2` is refused there, except its legend and legend-key furniture.
 */
const hasTypedArchiSceneProfile = (scene: Record<string, unknown>): boolean => {
  const refs = Array.isArray(scene.profileRefs) ? scene.profileRefs : [];
  if (!ARCHI_VIEW_PROFILES.some((p) => refs.includes(p))) return false;
  const refused = (r: unknown): boolean =>
    !isObj(r) ||
    typeof r.profile !== "string" ||
    typeof r.type !== "string" ||
    !ARCHI_VIEW_PROFILES.includes(r.profile) && !ARCHI_VIEW_EXTRA_ENTITY_TYPES.has(`${r.profile}:${r.type}`);
  return !recordBags(scene).some((bag) => isObj(bag) && Object.values(bag).some(refused));
};

export const hasArchi2Records = (section: DiagramNode): boolean =>
  isObj(section.scene) &&
  ((Array.isArray(section.scene.profileRefs) && section.scene.profileRefs.includes("archi@2")) ||
    recordBags(section.scene).some((bag) => isObj(bag) && Object.values(bag).some((r) => isObj(r) && r.profile === "archi@2")));

type Diag = ValidationIssue & { readonly subjectRef: string };
const SERVICE_TYPE_RE = /^(application|technology|business)-service$/;
const stepBoxMessage = (label: string, type: string): string =>
  `"${label}" is a step/behaviour element ("${type}"), not a component. An architecture diagram shows components only: put the step on an arrow, or move it to a process diagram (intent purpose "process-flow").` +
  (SERVICE_TYPE_RE.test(type)
    ? ` A service is behaviour: use ${type.replace(/-service$/, "-component")} or ${type.replace(/-service$/, "-interface")} for the component that offers it.`
    : "");

/** Scans a scene for step/behaviour boxes and step-class arrows; declared profile+type only, labels never read. */
const stepBoxIssuesIn = (scene: Record<string, unknown>, path: string): readonly Diag[] => {
  const out: Diag[] = [];
  const bags: readonly (readonly [string, unknown])[] = [["entities", scene.entities], ["relations", scene.relations]];
  for (const [bagName, bag] of bags) {
    if (!isObj(bag)) continue;
    const refused = bagName === "entities" ? REFUSED_ENTITY_TYPES : null;
    for (const [id, record] of Object.entries(bag)) {
      if (!isObj(record) || typeof record.profile !== "string" || typeof record.type !== "string") continue;
      const isStepBox = refused !== null && (refused[record.profile] ?? []).includes(record.type);
      const isStepEdge = refused === null && REFUSED_RELATION_TYPES.has(record.type.toLowerCase());
      if (!isStepBox && !isStepEdge) continue;
      const attributes = isObj(record.attributes) ? record.attributes : {};
      const nameAttr = isObj(attributes.name) ? attributes.name.value : undefined;
      out.push({
        path: `${path}.scene.${bagName}${pointerSegment(id)}`,
        code: isStepBox ? "archi2-foreign-record-disallowed" : "archi2-edge-class-disallowed",
        message: stepBoxMessage(typeof nameAttr === "string" ? nameAttr : id, record.type),
        subjectRef: id,
      });
    }
  }
  return out.sort((a, b) => (a.path === b.path ? a.code.localeCompare(b.code) : a.path.localeCompare(b.path)));
};

export const validateDiagramIntent = (section: DiagramNode, path: string, options: { requireIntent?: boolean } = {}): DiagramIntentResult => {
  const req = options.requireIntent ?? true;
  let raw: string | null = null;
  let intentPath = `${path}.scene.extensions`;
  if (section.scene !== undefined) {
    const matches = (Array.isArray(section.scene.extensions) ? section.scene.extensions : []).filter((e) => isObj(e) && e.namespace === DIAGRAM_INTENT_NAMESPACE);
    if (matches.length > 1) return fail(intentPath, "Duplicate sentropic:diagram-intent extension.");
    if (matches.length === 0) return req ? fail(intentPath, missingIntentMessage("in scene.extensions")) : passEmpty;
    const ext = matches[0] as Record<string, unknown>;
    if (ext.schemaVersion !== "1" || !isObj(ext.scope) || Object.keys(ext.scope).length !== 1 || ext.scope.kind !== "document" || typeof ext.source !== "string" || typeof ext.contentHash !== "string") return fail(intentPath, "Invalid sentropic:diagram-intent@1 envelope.");
    if (fnv1a64Hex(ext.source) !== ext.contentHash) return fail(intentPath, "sentropic:diagram-intent@1 contentHash mismatch.");
    raw = ext.source;
  } else if (section.syntax === "mermaid" && typeof section.source === "string") {
    intentPath = `${path}.source`;
    const m = (section.source.split(/\r?\n/, 1)[0] ?? "").match(/^%%\s*sentropic:diagram-intent\s+(.+)$/);
    if (!m) return req ? fail(intentPath, missingIntentMessage("on line 1 of the Mermaid source")) : passEmpty;
    raw = m[1]!.trim();
  } else return req ? fail(path, missingIntentMessage("in the section")) : passEmpty;

  let parsed: unknown;
  try { parsed = JSON.parse(raw); if (canonicalJson(parsed) !== raw) return fail(intentPath, "sentropic:diagram-intent@1 source is not RFC 8785 JCS canonical."); } catch { return fail(intentPath, "sentropic:diagram-intent@1 source is not valid JCS JSON."); }
  if (!isObj(parsed) || Object.keys(parsed).some((k) => !PAYLOAD_KEYS.has(k))) return fail(intentPath, "Invalid sentropic:diagram-intent@1 payload keys.");
  const { contract, purpose, justification, subjectRepos } = parsed;
  if (contract !== DIAGRAM_INTENT_CONTRACT || typeof purpose !== "string" || !Object.hasOwn(DIAGRAM_INTENTS, purpose)) return fail(intentPath, "Unknown diagram intent contract or purpose.");
  if (typeof justification !== "string" || justification.normalize("NFC") !== justification || justification.trim().length < 10 || justification.trim().length > 200) return fail(intentPath, "Diagram intent justification must be 10..200 NFC chars.");
  if (subjectRepos !== undefined && (!Array.isArray(subjectRepos) || subjectRepos.some((r) => typeof r !== "string" || r.normalize("NFC") !== r || r.length > 80 || !REPO_KEY_RE.test(r)))) return fail(intentPath, "Invalid subjectRepos in diagram intent.");
  const spec = DIAGRAM_INTENTS[purpose as DiagramPurpose];
  if (spec.kind === "architecture") {
    if (!isObj(section.scene)) return fail(path, `Architecture intent "${purpose}" requires an embedded scene.`);
    // R1 interim gate, evaluated BEFORE the profile gate so the author always gets
    // the actionable step-box refusal rather than a profile error.
    const stepBoxIssues = stepBoxIssuesIn(section.scene, path);
    if (stepBoxIssues.length > 0) return { ok: false, issues: stepBoxIssues };
    if (!hasTypedArchiSceneProfile(section.scene)) {
      return fail(`${path}.scene`, `Architecture intent "${purpose}" requires a typed architecture profile (archimate@2 or archi@2) and forbids disallowed profiles.`);
    }
  } else if (isObj(section.scene)) {
    if (hasDisallowedSceneProfile(section.scene, spec.allowedProfiles) || hasArchi2Records(section)) {
      return fail(`${path}.scene`, `Non-architecture intent "${purpose}" forbids disallowed profiles and archi@2 records.`);
    }
  }
  return { ok: true, intent: parsed as DiagramIntentPayload, viewKind: spec.viewKind, isArchitecture: spec.kind === "architecture" };
};
