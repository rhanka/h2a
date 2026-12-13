import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { baseDigest, canonicalJson } from "../editing/digest.js";
import { isEvidenceDossier, isReportDocument } from "../model.js";
import type { FocusDocument } from "../model.js";
import {
  DOSSIER_V1_2_SCHEMA_ID,
  DOSSIER_V2_1_SCHEMA_ID,
  DOSSIER_V2_2_SCHEMA_ID,
  REPORT_V1_1_SCHEMA_ID,
  collectComponentAnchors,
} from "../validation/index.js";
import type { ValidationIssue, ValidationResult } from "../validation/index.js";

export const FOCUS_ARTIFACT_TYPE = "focus-dossier" as const;
export const FOCUS_DOSSIER_CONTRACT = "focus-dossier/1" as const, FOCUS_DOSSIER_COMPONENTS_CONTRACT = "focus-dossier/1.1" as const, FOCUS_MAX_MANIFEST_BYTES = 1_048_576 as const;
export const FOCUS_VIEWS_CONTRACT = "focus-views/1" as const;
export const FOCUS_TEMPLATE_ID = "focus-dossier" as const;
export const FOCUS_DOCUMENT_PATH = "dossier.json" as const;
export const FOCUS_MANIFEST_PATH = "focus.manifest.json" as const;
export const FOCUS_VIEWS_PATH = "views.json" as const;
export const FOCUS_BINDING_NAME_PREFIX = "focus:" as const;
export const FOCUS_MAX_DOCUMENT_BYTES = 1_048_576 as const;
export const FOCUS_MAX_ANCHOR_LENGTH = 128 as const;
export const FOCUS_DEFAULT_MAX_BINDING_NAME_LENGTH = 128 as const;

const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const ANCHOR_FAMILIES = [
  "section",
  "option",
  "source",
  "citation",
  "evidenceGroup",
  "annex",
] as const;

export type FocusAnchorFamily = (typeof ANCHOR_FAMILIES)[number];

export interface FocusAnchorEntry {
  readonly id: string;
  readonly family: FocusAnchorFamily;
  readonly kind: string;
}

export interface FocusAnchorWithPath extends FocusAnchorEntry {
  readonly path: string;
}

export interface FocusManifestDocument {
  readonly path: typeof FOCUS_DOCUMENT_PATH;
  readonly schemaId: string;
  readonly digest: string;
  readonly bytes: number;
  readonly type: "decision" | "report";
}

export interface FocusManifestFileEntry {
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
}

export interface FocusManifestRenderer {
  readonly name: string;
  readonly version: string;
  readonly entry: string;
  readonly digest: string;
  readonly files: readonly FocusManifestFileEntry[];
  readonly capabilities: readonly string[];
}

export interface FocusManifestValidator {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
}

export interface FocusManifestRevision {
  readonly seq: number;
  readonly parentDigest: string | null;
  readonly createdAt: string;
}

/** Derived companion file listed in focus.manifest.json (empty when no derived file is emitted). */
export interface FocusDerivedFileEntry {
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
  readonly mimeType: string;
}

export interface FocusManifestGenerator {
  readonly name: string;
  readonly version: string;
}

export type FocusManifestSnapshotRef = { readonly id: string; readonly version: string; readonly digest: string }; export type FocusManifestComponentRef = { readonly id: string; readonly contractDigest: string }; export type FocusManifestValidationOptions = { readonly document?: FocusDocument };
/** Contract focus-dossier/1 (SPEC-r3 §2.4 & Annexe A). */
export interface FocusArtifactManifest {
  readonly artifactType: typeof FOCUS_ARTIFACT_TYPE;
  readonly contract: typeof FOCUS_DOSSIER_CONTRACT | typeof FOCUS_DOSSIER_COMPONENTS_CONTRACT;
  readonly templateId: typeof FOCUS_TEMPLATE_ID;
  readonly document: FocusManifestDocument;
  readonly renderer: FocusManifestRenderer;
  readonly validator: FocusManifestValidator;
  readonly revision: FocusManifestRevision;
  readonly anchors: readonly FocusAnchorEntry[];
  readonly derived: readonly FocusDerivedFileEntry[];
  readonly retiredRefs: readonly string[];
  readonly generator: FocusManifestGenerator;
  readonly contractSnapshot?: FocusManifestSnapshotRef; readonly components?: readonly FocusManifestComponentRef[];
}

export interface FocusDiagramDerivedEntry {
  readonly scene: Readonly<Record<string, unknown>>;
  readonly views: Readonly<Record<string, unknown>>;
}

/** Contract focus-views/1 (SPEC-r3 §2.4.1): canonical, no timestamp. */
export interface FocusViewsDocument {
  readonly contract: typeof FOCUS_VIEWS_CONTRACT;
  readonly documentDigest: string;
  readonly rendererDigest: string;
  readonly diagrams: Readonly<Record<string, FocusDiagramDerivedEntry>>;
}

export interface BuildFocusArtifactManifestInput {
  readonly document: FocusDocument;
  readonly renderer: FocusManifestRenderer;
  readonly validator: FocusManifestValidator;
  readonly generator: FocusManifestGenerator;
  readonly derived?: readonly FocusDerivedFileEntry[];
  readonly previousManifest?: FocusArtifactManifest;
  readonly createdAt: string;
}

export interface BuildFocusViewsDocumentInput {
  readonly documentDigest: string;
  readonly rendererDigest: string;
  readonly diagrams: Readonly<Record<string, FocusDiagramDerivedEntry>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const compareUtf16 = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const uniqueSorted = (values: readonly string[]): string[] =>
  [...new Set(values)].sort(compareUtf16);

/** RFC 8785 canonical JSON string without trailing newline. */
export const canonicalJsonString = (value: unknown): string => canonicalJson(value);

/** UTF-8 bytes of RFC 8785 canonical JSON without trailing newline. */
export const canonicalJsonBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(canonicalJson(value));

export const canonicalByteLength = (value: unknown): number =>
  canonicalJsonBytes(value).byteLength;

/** SHA-256 digest of raw bytes, prefixed with `sha256:`. Pure JS (Node & browser identical). */
export const digestBytes = (bytes: Uint8Array): string =>
  `sha256:${bytesToHex(sha256(bytes))}`;

/** Canonical document digest (`sha256:<hex>`), computed before any section enrichment. */
export const documentDigest = (doc: FocusDocument): string => baseDigest(doc);

/**
 * Canonical SHA-256 digest of the DS static kit manifest (SPEC-r3 §2.4.1):
 * RFC 8785 bytes without trailing newline, prefixed `sha256:`.
 */
export const rendererManifestDigest = (
  staticManifest: Readonly<Record<string, unknown>>,
): string => baseDigest(staticManifest);

export const bindingNameForDocumentRef = (ref: string): string =>
  `${FOCUS_BINDING_NAME_PREFIX}${ref}`;

export const resolveDocumentSchemaId = (doc: FocusDocument): string => {
  if (isReportDocument(doc)) return REPORT_V1_1_SCHEMA_ID;
  if (isEvidenceDossier(doc)) return doc.schemaVersion === 2.1 ? DOSSIER_V2_1_SCHEMA_ID : DOSSIER_V2_2_SCHEMA_ID;
  return DOSSIER_V1_2_SCHEMA_ID;
};

/** Safe relative bundle path: no leading slash, no traversal, no backslash, no drive letter. */
export function isSafeBundleRelativePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  const segments = path.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** Extract every anchorable entity definition with its exact JSON path (SPEC-r3 §2.7 R1). */
export function extractDocumentAnchorsWithPaths(doc: FocusDocument): FocusAnchorWithPath[] {
  const entries: FocusAnchorWithPath[] = [];
  doc.sections.forEach((section, index) => {
    const sectionPath = `$.sections[${index}]`;
    if (section.kind === "component") return void collectComponentAnchors(section, sectionPath, entries);
    entries.push({
      id: section.id,
      family: "section",
      kind: section.kind,
      path: `${sectionPath}.id`,
    });
    if (section.kind === "optionSet") {
      section.options.forEach((option, optionIndex) => {
        entries.push({
          id: option.id,
          family: "option",
          kind: option.kind,
          path: `${sectionPath}.options[${optionIndex}].id`,
        });
      });
    }
  });
  if (isEvidenceDossier(doc)) {
    doc.sources.forEach((source, index) => {
      entries.push({
        id: source.id,
        family: "source",
        kind: "source",
        path: `$.sources[${index}].id`,
      });
    });
    doc.citations.forEach((citation, index) => {
      entries.push({
        id: citation.id,
        family: "citation",
        kind: "citation",
        path: `$.citations[${index}].id`,
      });
    });
    doc.evidenceGroups.forEach((group, index) => {
      entries.push({
        id: group.id,
        family: "evidenceGroup",
        kind: "evidenceGroup",
        path: `$.evidenceGroups[${index}].id`,
      });
    });
    doc.annexes.forEach((annex, index) => {
      entries.push({
        id: annex.id,
        family: "annex",
        kind: "annex",
        path: `$.annexes[${index}].id`,
      });
    });
  }
  return entries;
}

/** Deterministic anchor table (`id`, `family`, `kind`) for `focus.manifest.json`. */
export function extractDocumentAnchors(doc: FocusDocument): FocusAnchorEntry[] {
  return extractDocumentAnchorsWithPaths(doc)
    .map(({ id, family, kind }) => ({ id, family, kind }))
    .sort((a, b) => compareUtf16(a.id, b.id));
}

/**
 * Compute next revision metadata and cumulative retiredRefs (SPEC-r3 Annexe A & FA-H1 step 3):
 * - First revision: seq = 1, parentDigest = null, retiredRefs = []
 * - Same document (e.g., kit upgrade): seq, parentDigest and retiredRefs preserved
 * - Changed document: seq = prev.seq + 1, parentDigest = prev.document.digest, retiredRefs accumulated
 */
export function computeNextRevisionAndRetiredRefs(
  currentDigest: string,
  currentAnchors: readonly FocusAnchorEntry[],
  previousManifest?: FocusArtifactManifest,
): { readonly seq: number; readonly parentDigest: string | null; readonly retiredRefs: readonly string[] } {
  if (previousManifest === undefined) {
    return { seq: 1, parentDigest: null, retiredRefs: [] };
  }
  if (previousManifest.document.digest === currentDigest) {
    return {
      seq: previousManifest.revision.seq,
      parentDigest: previousManifest.revision.parentDigest,
      retiredRefs: uniqueSorted(previousManifest.retiredRefs),
    };
  }
  const currentIds = new Set(currentAnchors.map((anchor) => anchor.id));
  const newlyRetired = previousManifest.anchors
    .filter((anchor) => !currentIds.has(anchor.id))
    .map((anchor) => anchor.id);
  return {
    seq: previousManifest.revision.seq + 1,
    parentDigest: previousManifest.document.digest,
    retiredRefs: uniqueSorted([...previousManifest.retiredRefs, ...newlyRetired]),
  };
}

export function buildDerivedFileEntry(
  path: string,
  value: unknown,
  mimeType: string,
): FocusDerivedFileEntry {
  if (!isSafeBundleRelativePath(path)) {
    throw new Error(`Invalid derived relative bundle path: ${path}`);
  }
  if (typeof mimeType !== "string" || mimeType.trim().length === 0) {
    throw new Error("Derived file entry requires a non-empty mimeType");
  }
  const bytes = value instanceof Uint8Array ? value : canonicalJsonBytes(value);
  return {
    path,
    digest: digestBytes(bytes),
    bytes: bytes.byteLength,
    mimeType,
  };
}

export function buildFocusViewsDocument(
  input: BuildFocusViewsDocumentInput,
): FocusViewsDocument {
  if (!SHA256_DIGEST_RE.test(input.documentDigest)) {
    throw new Error("focus-views/1 requires a sha256:-prefixed documentDigest");
  }
  if (!SHA256_DIGEST_RE.test(input.rendererDigest)) {
    throw new Error("focus-views/1 requires a sha256:-prefixed rendererDigest");
  }
  return {
    contract: FOCUS_VIEWS_CONTRACT,
    documentDigest: input.documentDigest,
    rendererDigest: input.rendererDigest,
    diagrams: input.diagrams,
  };
}

export const extractDocumentComponents = (doc: FocusDocument): FocusManifestComponentRef[] => ((map) => { for (const stack: unknown[] = [...doc.sections]; stack.length;) ((cur) => isRecord(cur) && cur.kind === "component" && typeof cur.component === "string" && typeof cur.contractDigest === "string" && ((id) => (map.has(id) && map.get(id) !== cur.contractDigest && (() => { throw new Error(`Inconsistent contractDigest for "${id}"`); })(), map.set(id, cur.contractDigest as string), isRecord(cur.slots) && Object.values(cur.slots).forEach(xs => Array.isArray(xs) && stack.push(...xs))))(cur.component.startsWith("ui://sentropic/components/") ? cur.component.slice(26) : cur.component))(stack.pop()); return [...map.entries()].sort(([a], [b]) => compareUtf16(a, b)).map(([id, contractDigest]) => ({ id, contractDigest })); })(new Map<string, string>());
export function buildFocusArtifactManifest(
  input: BuildFocusArtifactManifestInput,
): FocusArtifactManifest {
  const bytes = canonicalJsonBytes(input.document);
  const digest = digestBytes(bytes);
  const anchors = extractDocumentAnchors(input.document);
  const { seq, parentDigest, retiredRefs } = computeNextRevisionAndRetiredRefs(
    digest,
    anchors,
    input.previousManifest,
  );
  const compSnap = isEvidenceDossier(input.document) && input.document.schemaVersion === 2.1 ? input.document.contractSnapshot : undefined;
  const manifest: FocusArtifactManifest = {
    artifactType: FOCUS_ARTIFACT_TYPE,
    contract: compSnap ? FOCUS_DOSSIER_COMPONENTS_CONTRACT : FOCUS_DOSSIER_CONTRACT,
    templateId: FOCUS_TEMPLATE_ID,
    document: {
      path: FOCUS_DOCUMENT_PATH,
      schemaId: resolveDocumentSchemaId(input.document),
      digest,
      bytes: bytes.byteLength,
      type: isReportDocument(input.document) ? "report" : "decision",
    },
    renderer: {
      name: input.renderer.name,
      version: input.renderer.version,
      entry: input.renderer.entry,
      digest: input.renderer.digest,
      files: input.renderer.files.map((file) => ({
        path: file.path,
        digest: file.digest,
        bytes: file.bytes,
      })),
      capabilities: [...input.renderer.capabilities],
    },
    validator: {
      name: input.validator.name,
      version: input.validator.version,
      digest: input.validator.digest,
    },
    revision: {
      seq,
      parentDigest,
      createdAt: input.createdAt,
    },
    anchors,
    derived: (input.derived ?? []).map((entry) => ({
      path: entry.path,
      digest: entry.digest,
      bytes: entry.bytes,
      mimeType: entry.mimeType,
    })),
    retiredRefs,
    generator: {
      name: input.generator.name,
      version: input.generator.version,
    },
    ...(compSnap ? { contractSnapshot: { id: compSnap.id, version: compSnap.version, digest: compSnap.digest }, components: extractDocumentComponents(input.document) } : {}),
  };
  const checked = validateFocusArtifactManifest(manifest, { document: input.document });
  if (!checked.ok) {
    throw new Error(
      `Invalid focus.manifest.json: ${checked.issues.map((i) => `${i.path} ${i.code}: ${i.message}`).join("; ")}`,
    );
  }
  return checked.value;
}

const pushIssue = (issues: ValidationIssue[], path: string, code: string, message: string): void => {
  issues.push({ path, code, message });
};

const checkClosedKeys = (
  obj: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
  required: readonly string[],
  issues: ValidationIssue[],
): void => {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      pushIssue(issues, `${path}.${key}`, "unknown_field", "field not in the closed schema");
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) {
      pushIssue(issues, `${path}.${key}`, "missing_field", "required field is missing");
    }
  }
};

const checkNonEmptyString = (value: unknown, path: string, issues: ValidationIssue[]): value is string => {
  if (typeof value !== "string" || value.trim().length === 0) {
    pushIssue(issues, path, "invalid_type", "expected a non-empty string");
    return false;
  }
  return true;
};

const checkDigest = (value: unknown, path: string, issues: ValidationIssue[]): value is string => {
  if (typeof value !== "string" || !SHA256_DIGEST_RE.test(value)) {
    pushIssue(issues, path, "invalid_digest", "expected sha256:<64-lowercase-hex>");
    return false;
  }
  return true;
};

const checkSafePath = (value: unknown, path: string, issues: ValidationIssue[]): value is string => {
  if (typeof value !== "string" || !isSafeBundleRelativePath(value)) {
    pushIssue(issues, path, "invalid_path", "expected a safe relative bundle path without traversal or leading slash");
    return false;
  }
  return true;
};

const checkNonNegInt = (value: unknown, path: string, issues: ValidationIssue[]): value is number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    pushIssue(issues, path, "invalid_type", "expected a non-negative integer");
    return false;
  }
  return true;
};

/** Closed validation for focus-views/1 companion JSON (SPEC-r3 §2.4.1). */
export function validateFocusViewsDocument(
  value: unknown,
  expected?: { readonly documentDigest?: string; readonly rendererDigest?: string },
): ValidationResult<FocusViewsDocument> {
  const issues: ValidationIssue[] = [];
  if (!isRecord(value)) {
    return { ok: false, issues: [{ path: "$", code: "invalid_type", message: "expected an object" }] };
  }
  checkClosedKeys(value, "$", ["contract", "documentDigest", "rendererDigest", "diagrams"], ["contract", "documentDigest", "rendererDigest", "diagrams"], issues);
  if (value.contract !== FOCUS_VIEWS_CONTRACT) {
    pushIssue(issues, "$.contract", "invalid_contract", `expected "${FOCUS_VIEWS_CONTRACT}"`);
  }
  if (checkDigest(value.documentDigest, "$.documentDigest", issues) && expected?.documentDigest !== undefined && value.documentDigest !== expected.documentDigest) {
    pushIssue(issues, "$.documentDigest", "views_document_digest_mismatch", "views.json documentDigest does not match manifest document digest");
  }
  if (checkDigest(value.rendererDigest, "$.rendererDigest", issues) && expected?.rendererDigest !== undefined && value.rendererDigest !== expected.rendererDigest) {
    pushIssue(issues, "$.rendererDigest", "views_renderer_digest_mismatch", "views.json rendererDigest does not match manifest renderer digest");
  }
  if (!isRecord(value.diagrams)) {
    pushIssue(issues, "$.diagrams", "invalid_type", "expected a diagram map indexed by section id");
  } else {
    for (const [sectionId, entry] of Object.entries(value.diagrams)) {
      const entryPath = `$.diagrams[${JSON.stringify(sectionId)}]`;
      if (!isRecord(entry)) {
        pushIssue(issues, entryPath, "invalid_type", "expected an object with scene and views");
        continue;
      }
      checkClosedKeys(entry, entryPath, ["scene", "views"], ["scene", "views"], issues);
      if (!isRecord(entry.scene)) {
        pushIssue(issues, `${entryPath}.scene`, "invalid_type", "expected a scene object");
      }
      if (!isRecord(entry.views)) {
        pushIssue(issues, `${entryPath}.views`, "invalid_type", "expected a views object");
      }
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: value as unknown as FocusViewsDocument };
}

/** Closed validation for focus-dossier/1 manifest (SPEC-r3 Annexe A). */
function validateManifestCore(value: unknown, options?: FocusManifestValidationOptions, historical = false): ValidationResult<FocusArtifactManifest> {
  const issues: ValidationIssue[] = []; let rawBytes: number | undefined;
  if (typeof value === "string" || value instanceof Uint8Array) {
    const raw = typeof value === "string" ? new TextEncoder().encode(value) : value; if ((rawBytes = raw.byteLength) > FOCUS_MAX_MANIFEST_BYTES) return { ok: false, issues: [{ path: "$", code: "MANIFEST_SIZE_EXCEEDED", message: `manifest ${rawBytes} bytes exceed ${FOCUS_MAX_MANIFEST_BYTES}` }] };
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)); } catch { return { ok: false, issues: [{ path: "$", code: "invalid_json", message: "invalid UTF-8 or JSON manifest" }] }; }
  }
  if (!isRecord(value)) {
    return { ok: false, issues: [{ path: "$", code: "invalid_type", message: "expected a manifest object" }] };
  }
  const topKeys = [
    "artifactType",
    "contract",
    "templateId",
    "document",
    "renderer",
    "validator",
    "revision",
    "anchors",
    "derived",
    "retiredRefs",
    "generator",
  ] as const;
  const isV11 = value.contract === FOCUS_DOSSIER_COMPONENTS_CONTRACT, allowedTop = isV11 ? [...topKeys, "contractSnapshot", "components"] : topKeys;
  checkClosedKeys(value, "$", allowedTop, allowedTop, issues);

  if (value.artifactType !== FOCUS_ARTIFACT_TYPE) {
    pushIssue(issues, "$.artifactType", "invalid_manifest", `expected "${FOCUS_ARTIFACT_TYPE}"`);
  }
  const docSnap = options?.document && isEvidenceDossier(options.document) && options.document.schemaVersion === 2.1 ? options.document.contractSnapshot : undefined;
  if ((value.contract !== FOCUS_DOSSIER_CONTRACT && !isV11) || (docSnap !== undefined && !isV11)) {
    pushIssue(issues, "$.contract", "invalid_contract", `expected "${docSnap ? FOCUS_DOSSIER_COMPONENTS_CONTRACT : FOCUS_DOSSIER_CONTRACT}"`);
  }
  if (value.templateId !== FOCUS_TEMPLATE_ID) {
    pushIssue(issues, "$.templateId", "invalid_manifest", `expected "${FOCUS_TEMPLATE_ID}"`);
  }

  if (!isRecord(value.document)) {
    pushIssue(issues, "$.document", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.document, "$.document", ["path", "schemaId", "digest", "bytes", "type"], ["path", "schemaId", "digest", "bytes", "type"], issues);
    if (value.document.path !== FOCUS_DOCUMENT_PATH) {
      pushIssue(issues, "$.document.path", "invalid_path", `expected "${FOCUS_DOCUMENT_PATH}"`);
    }
    checkNonEmptyString(value.document.schemaId, "$.document.schemaId", issues);
    checkDigest(value.document.digest, "$.document.digest", issues);
    checkNonNegInt(value.document.bytes, "$.document.bytes", issues);
    if (value.document.type !== "decision" && value.document.type !== "report") {
      pushIssue(issues, "$.document.type", "invalid_enum", 'expected "decision" or "report"');
    }
  }

  if (!isRecord(value.renderer)) {
    pushIssue(issues, "$.renderer", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.renderer, "$.renderer", ["name", "version", "entry", "digest", "files", "capabilities"], ["name", "version", "entry", "digest", "files", "capabilities"], issues);
    checkNonEmptyString(value.renderer.name, "$.renderer.name", issues);
    checkNonEmptyString(value.renderer.version, "$.renderer.version", issues);
    checkSafePath(value.renderer.entry, "$.renderer.entry", issues);
    checkDigest(value.renderer.digest, "$.renderer.digest", issues);
    if (!Array.isArray(value.renderer.files)) {
      pushIssue(issues, "$.renderer.files", "invalid_type", "expected an array");
    } else {
      value.renderer.files.forEach((file, index) => {
        const fPath = `$.renderer.files[${index}]`;
        if (!isRecord(file)) {
          pushIssue(issues, fPath, "invalid_type", "expected an object");
          return;
        }
        checkClosedKeys(file, fPath, ["path", "digest", "bytes"], ["path", "digest", "bytes"], issues);
        checkSafePath(file.path, `${fPath}.path`, issues);
        checkDigest(file.digest, `${fPath}.digest`, issues);
        checkNonNegInt(file.bytes, `${fPath}.bytes`, issues);
      });
    }
    if (!Array.isArray(value.renderer.capabilities)) {
      pushIssue(issues, "$.renderer.capabilities", "invalid_type", "expected an array");
    } else {
      value.renderer.capabilities.forEach((cap, index) => {
        checkNonEmptyString(cap, `$.renderer.capabilities[${index}]`, issues);
      });
    }
  }

  if (!isRecord(value.validator)) {
    pushIssue(issues, "$.validator", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.validator, "$.validator", ["name", "version", "digest"], ["name", "version", "digest"], issues);
    checkNonEmptyString(value.validator.name, "$.validator.name", issues);
    checkNonEmptyString(value.validator.version, "$.validator.version", issues);
    checkDigest(value.validator.digest, "$.validator.digest", issues);
  }

  if (!isRecord(value.revision)) {
    pushIssue(issues, "$.revision", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.revision, "$.revision", ["seq", "parentDigest", "createdAt"], ["seq", "parentDigest", "createdAt"], issues);
    if (typeof value.revision.seq !== "number" || !Number.isSafeInteger(value.revision.seq) || value.revision.seq < 1) {
      pushIssue(issues, "$.revision.seq", "invalid_type", "expected a positive integer >= 1");
    }
    if (value.revision.parentDigest !== null) {
      checkDigest(value.revision.parentDigest, "$.revision.parentDigest", issues);
    }
    checkNonEmptyString(value.revision.createdAt, "$.revision.createdAt", issues);
  }

  if (!Array.isArray(value.anchors)) {
    pushIssue(issues, "$.anchors", "invalid_type", "expected an array");
  } else {
    const seenAnchors = new Set<string>();
    value.anchors.forEach((anchor, index) => {
      const aPath = `$.anchors[${index}]`;
      if (!isRecord(anchor)) {
        pushIssue(issues, aPath, "invalid_type", "expected an object");
        return;
      }
      checkClosedKeys(anchor, aPath, ["id", "family", "kind"], ["id", "family", "kind"], issues);
      if (checkNonEmptyString(anchor.id, `${aPath}.id`, issues)) {
        if (seenAnchors.has(anchor.id)) {
          pushIssue(issues, `${aPath}.id`, "duplicate_id", `duplicate anchor id "${anchor.id}" in manifest`);
        } else {
          seenAnchors.add(anchor.id);
        }
      }
      if (typeof anchor.family !== "string" || !(ANCHOR_FAMILIES as readonly string[]).includes(anchor.family)) {
        pushIssue(issues, `${aPath}.family`, "invalid_enum", `expected one of: ${ANCHOR_FAMILIES.join(" | ")}`);
      }
      checkNonEmptyString(anchor.kind, `${aPath}.kind`, issues);
    });
  }

  if (!Array.isArray(value.derived)) {
    pushIssue(issues, "$.derived", "invalid_type", "expected an array");
  } else {
    value.derived.forEach((entry, index) => {
      const dPath = `$.derived[${index}]`;
      if (!isRecord(entry)) {
        pushIssue(issues, dPath, "invalid_type", "expected an object");
        return;
      }
      checkClosedKeys(entry, dPath, ["path", "digest", "bytes", "mimeType"], ["path", "digest", "bytes", "mimeType"], issues);
      checkSafePath(entry.path, `${dPath}.path`, issues);
      checkDigest(entry.digest, `${dPath}.digest`, issues);
      checkNonNegInt(entry.bytes, `${dPath}.bytes`, issues);
      checkNonEmptyString(entry.mimeType, `${dPath}.mimeType`, issues);
    });
  }

  if (!Array.isArray(value.retiredRefs)) {
    pushIssue(issues, "$.retiredRefs", "invalid_type", "expected an array");
  } else {
    value.retiredRefs.forEach((ref, index) => {
      checkNonEmptyString(ref, `$.retiredRefs[${index}]`, issues);
    });
  }

  if (!isRecord(value.generator)) {
    pushIssue(issues, "$.generator", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.generator, "$.generator", ["name", "version"], ["name", "version"], issues);
    checkNonEmptyString(value.generator.name, "$.generator.name", issues);
    checkNonEmptyString(value.generator.version, "$.generator.version", issues);
  }

  isV11 && (!historical && !docSnap && pushIssue(issues, "$", "MANIFEST_DOCUMENT_REQUIRED", "focus-dossier/1.1 manifest requires v2.1 document with contractSnapshot"), !isRecord(value.contractSnapshot) ? pushIssue(issues, "$.contractSnapshot", "invalid_type", "expected an object") : ((s) => (checkClosedKeys(s, "$.contractSnapshot", ["id", "version", "digest"], ["id", "version", "digest"], issues), (typeof s.id !== "string" || s.id.length > 128 || !/^[a-z][a-z0-9-]{0,62}(?:\.[a-z][a-z0-9-]{0,62})*$/.test(s.id)) && pushIssue(issues, "$.contractSnapshot.id", "invalid_type", "invalid snapshot id"), checkNonEmptyString(s.version, "$.contractSnapshot.version", issues), checkDigest(s.digest, "$.contractSnapshot.digest", issues), docSnap && (s.id !== docSnap.id || s.version !== docSnap.version || s.digest !== docSnap.digest) && pushIssue(issues, "$.contractSnapshot", "SNAPSHOT_REF_MISMATCH", "contractSnapshot mismatch")))(value.contractSnapshot), !Array.isArray(value.components) ? pushIssue(issues, "$.components", "invalid_type", "expected an array") : ((seenC, wanted, prev) => ((value.components as unknown[]).forEach((c, idx) => ((cp) => !isRecord(c) ? pushIssue(issues, cp, "invalid_type", "expected an object") : (checkClosedKeys(c, cp, ["id", "contractDigest"], ["id", "contractDigest"], issues), ((okId, okDig) => !okId ? pushIssue(issues, `${cp}.id`, "invalid_type", "invalid ComponentId") : seenC.has(c.id as string) ? pushIssue(issues, `${cp}.id`, "MANIFEST_DUPLICATE", `duplicate "${c.id}"`) : (prev.id && compareUtf16(c.id as string, prev.id) <= 0 && pushIssue(issues, `${cp}.id`, "CONTRACT_ORDER", "unsorted components"), seenC.add(c.id as string), prev.id = c.id as string, wanted && okDig && ((w) => w === undefined ? pushIssue(issues, cp, "MANIFEST_COMPONENT_EXTRA", `unused "${c.id}"`) : w !== c.contractDigest && pushIssue(issues, `${cp}.contractDigest`, "MANIFEST_DIGEST_MISMATCH", `digest mismatch "${c.id}"`))(wanted.get(c.id as string))))(typeof c.id === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(c.id), checkDigest(c.contractDigest, `${cp}.contractDigest`, issues))))(`$.components[${idx}]`)), wanted && [...wanted.keys()].forEach(id => !seenC.has(id) && pushIssue(issues, "$.components", "MANIFEST_COMPONENT_MISSING", `missing "${id}"`))))(new Set<string>(), docSnap ? new Map(extractDocumentComponents(options!.document!).map(c => [c.id, c.contractDigest])) : undefined, { id: "" }));
  try { Math.max(rawBytes ?? 0, canonicalByteLength(value)) > FOCUS_MAX_MANIFEST_BYTES && pushIssue(issues, "$", "MANIFEST_SIZE_EXCEEDED", `manifest exceeds ${FOCUS_MAX_MANIFEST_BYTES} bytes`); } catch { pushIssue(issues, "$", "invalid_json", "non-canonical manifest value"); }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: value as unknown as FocusArtifactManifest };
}
export const validateFocusArtifactManifest = (value: unknown, options?: FocusManifestValidationOptions): ValidationResult<FocusArtifactManifest> => validateManifestCore(value, options, false), validatePreviousFocusManifest = (value: unknown): ValidationResult<FocusArtifactManifest> => validateManifestCore(value, undefined, true);
