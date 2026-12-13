import { isReportDocument } from "../model.js";
import type { FocusDocument } from "../model.js";
import {
  DecisionDossierValidationError,
  validateDecisionDossierReadability,
  validateFocusDocument,
} from "../validation/index.js";
import type { ReadabilityOptions, ValidationIssue, ValidationModeOptions } from "../validation/index.js";

import {
  FOCUS_DEFAULT_MAX_BINDING_NAME_LENGTH,
  FOCUS_MAX_ANCHOR_LENGTH,
  FOCUS_MAX_DOCUMENT_BYTES,
  bindingNameForDocumentRef,
  canonicalJsonString,
  computeNextRevisionAndRetiredRefs,
  digestBytes,
  extractDocumentAnchors,
  extractDocumentAnchorsWithPaths,
  resolveDocumentSchemaId,
  validatePreviousFocusManifest,
} from "./manifest.js";
import type { FocusAnchorEntry, FocusArtifactManifest } from "./manifest.js";

const DISALLOWED_ANCHOR_CHARS_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

export interface FocusArtifactCheckOptions {
  /** Optional previous focus.manifest.json: activates revision rules R3 and R4. */
  readonly previousManifest?: unknown;
  /** Maximum canonical UTF-8 byte length of dossier.json (defaults to 1 048 576; null disables). */
  readonly maxDocumentBytes?: number | null;
  /** Maximum UTF-16 length of `focus:<doc.ref>` bindingName (defaults to 128, radar profile). */
  readonly maxBindingNameLength?: number;
  /** Skip readability gate when caller checks structural/artifact identity only (defaults to false). */
  readonly skipReadability?: boolean;
  /** Optional readability profile forwarded to validateDecisionDossierReadability. */
  readonly readabilityOptions?: ReadabilityOptions;
  /** Optional authoring or history mode forwarded to document validation. */
  readonly mode?: ValidationModeOptions["mode"];
  readonly contractSnapshot?: ValidationModeOptions["contractSnapshot"];
  readonly assetInventory?: ValidationModeOptions["assetInventory"];
}

export interface FocusArtifactCheckOk {
  readonly ok: true;
  readonly document: FocusDocument;
  readonly documentType: "decision" | "report";
  readonly schemaId: string;
  readonly bindingName: string;
  readonly documentDigest: string;
  readonly bytes: number;
  readonly canonicalJson: string;
  readonly anchors: readonly FocusAnchorEntry[];
  readonly retiredRefs: readonly string[];
  readonly revisionSeq: number;
}

export interface FocusArtifactCheckRefused {
  readonly ok: false;
  readonly issues: readonly ValidationIssue[];
}

export type FocusArtifactCheckResult =
  | FocusArtifactCheckOk
  | FocusArtifactCheckRefused;

/** R5: non-empty, <= 128 characters, no whitespace and no control characters. */
export function isAnchorableId(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= FOCUS_MAX_ANCHOR_LENGTH &&
    !DISALLOWED_ANCHOR_CHARS_RE.test(value)
  );
}

/**
 * Common Focus artifact gate (FA-H1 / SPEC-r3 §2.4 & §2.7).
 *
 * Always checks:
 * - Closed schema + semantic rules including R2 (`duplicate_id`) across all v1/v2 families
 * - Presentation readability gate (unless `skipReadability: true`)
 * - R5 (`focus-anchor-not-anchorable`) on `doc.ref` (header anchor) and every entity `id`
 * - R6 (`focus-anchor-equals-document-ref`) on every entity `id`
 * - `focus:<doc.ref>` bindingName profile ceiling (default 128)
 * - Canonical `dossier.json` UTF-8 size ceiling (default 1 048 576 bytes)
 *
 * When `previousManifest` is provided, also checks:
 * - R3 (`focus-anchor-kind-changed`) on every retained `id`
 * - R4 (`focus-anchor-reused`) against cumulative `previousManifest.retiredRefs`
 */
export function checkFocusArtifact(
  input: unknown,
  options: FocusArtifactCheckOptions = {},
): FocusArtifactCheckResult {
  const structural = validateFocusDocument(input, { mode: options.mode, contractSnapshot: options.contractSnapshot, assetInventory: options.assetInventory });
  if (!structural.ok) return { ok: false, issues: structural.issues };

  const doc = structural.value;
  const issues: ValidationIssue[] = [];

  if (!options.skipReadability) {
    issues.push(...validateDecisionDossierReadability(doc, options.readabilityOptions));
  }

  // Header anchor (doc.ref) must satisfy R5 and profile bindingName length.
  if (!isAnchorableId(doc.ref)) {
    issues.push({
      path: "$.ref",
      code: "focus-anchor-not-anchorable",
      message: `document ref ${JSON.stringify(doc.ref)} must be 1–${FOCUS_MAX_ANCHOR_LENGTH} characters with no whitespace or control characters`,
    });
  }

  const maxBindingNameLength =
    options.maxBindingNameLength ?? FOCUS_DEFAULT_MAX_BINDING_NAME_LENGTH;
  const bindingName = bindingNameForDocumentRef(doc.ref);
  if (bindingName.length > maxBindingNameLength) {
    issues.push({
      path: "$.ref",
      code: "focus-binding-name-too-long",
      message: `bindingName "${bindingName}" has length ${bindingName.length}, exceeding profile limit ${maxBindingNameLength}`,
    });
  }

  // R5 & R6 across every anchorable entity (section, option, source, citation, evidenceGroup, annex).
  const anchorsWithPaths = extractDocumentAnchorsWithPaths(doc);
  for (const entry of anchorsWithPaths) {
    if (!isAnchorableId(entry.id)) {
      issues.push({
        path: entry.path,
        code: "focus-anchor-not-anchorable",
        message: `anchor id ${JSON.stringify(entry.id)} must be 1–${FOCUS_MAX_ANCHOR_LENGTH} characters with no whitespace or control characters`,
      });
    }
    if (entry.id === doc.ref) {
      issues.push({
        path: entry.path,
        code: "focus-anchor-equals-document-ref",
        message: `node id "${entry.id}" collides with document ref "${doc.ref}", which is reserved for the header anchor`,
      });
    }
  }

  // Canonical bytes without trailing newline + document size ceiling.
  const canonical = canonicalJsonString(doc);
  const canonicalBytes = new TextEncoder().encode(canonical);
  const digest = digestBytes(canonicalBytes);
  const maxDocumentBytes =
    options.maxDocumentBytes === undefined ? FOCUS_MAX_DOCUMENT_BYTES : options.maxDocumentBytes;
  if (maxDocumentBytes !== null && canonicalBytes.byteLength > maxDocumentBytes) {
    issues.push({
      path: "$",
      code: "focus-document-too-large",
      message: `canonical dossier.json is ${canonicalBytes.byteLength} bytes, exceeding the ${maxDocumentBytes}-byte limit`,
    });
  }

  // Revision rules R3 & R4 apply only when previousManifest is supplied.
  let previousManifest: FocusArtifactManifest | undefined;
  if (options.previousManifest !== undefined) {
    const manifestCheck = validatePreviousFocusManifest(options.previousManifest);
    if (!manifestCheck.ok) {
      for (const issue of manifestCheck.issues) {
        const suffix = issue.path === "$" ? "" : issue.path.slice(1);
        issues.push({
          path: `$.previousManifest${suffix}`,
          code: issue.code,
          message: issue.message,
        });
      }
    } else {
      previousManifest = manifestCheck.value;
      const previousById = new Map(previousManifest.anchors.map((a) => [a.id, a]));
      const retiredSet = new Set(previousManifest.retiredRefs);

      for (const entry of anchorsWithPaths) {
        if (retiredSet.has(entry.id)) {
          issues.push({
            path: entry.path,
            code: "focus-anchor-reused",
            message: `retired anchor id "${entry.id}" cannot be reused in a later revision`,
          });
          continue;
        }
        const prev = previousById.get(entry.id);
        if (prev !== undefined && (prev.family !== entry.family || prev.kind !== entry.kind)) {
          issues.push({
            path: entry.path,
            code: "focus-anchor-kind-changed",
            message: `anchor id "${entry.id}" changed from ${prev.family}/${prev.kind} to ${entry.family}/${entry.kind}`,
          });
        }
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const anchors = extractDocumentAnchors(doc);
  const { seq, retiredRefs } = computeNextRevisionAndRetiredRefs(digest, anchors, previousManifest);

  return {
    ok: true,
    document: doc,
    documentType: isReportDocument(doc) ? "report" : "decision",
    schemaId: resolveDocumentSchemaId(doc),
    bindingName,
    documentDigest: digest,
    bytes: canonicalBytes.byteLength,
    canonicalJson: canonical,
    anchors,
    retiredRefs,
    revisionSeq: seq,
  };
}

/** Assert the common artifact gate or throw DecisionDossierValidationError with all structured issues. */
export function assertFocusArtifact(
  input: unknown,
  options: FocusArtifactCheckOptions = {},
): FocusArtifactCheckOk {
  const result = checkFocusArtifact(input, options);
  if (!result.ok) {
    throw new DecisionDossierValidationError(result.issues);
  }
  return result;
}
export type FocusStandaloneArtifactCheckResult = { readonly ok: true; readonly bytes: number } | { readonly ok: false; readonly bytes: number; readonly issues: readonly ValidationIssue[] };
export function checkStandaloneArtifact(html: string): FocusStandaloneArtifactCheckResult {
  const bytes = new TextEncoder().encode(html).byteLength, issues: ValidationIssue[] = [], noComments = html.replace(/<script\b([^<>]*)>[\s\S]*?(?:<\/script>|$)/gi, "<script$1></script>").replace(/<!--[\s\S]*?-->/g, ""), hm = noComments.match(/<head\b[^<>]*>([\s\S]*?)<\/head>/i), bodyIdx = noComments.search(/<body\b/i), effHead = hm && (bodyIdx < 0 || (hm.index ?? 0) < bodyIdx) ? hm[1]!.replace(/<script\b[^<>]*>[\s\S]*?(?:<\/script>|$)/gi, "").replace(/<style\b[^<>]*>[\s\S]*?(?:<\/style>|$)/gi, "").replace(/<title\b[^<>]*>[\s\S]*?(?:<\/title>|$)/gi, "").replace(/<noscript\b[^<>]*>[\s\S]*?(?:<\/noscript>|$)/gi, "").replace(/<template\b[^<>]*>[\s\S]*?(?:<\/template>|$)/gi, "") : "", csps = [...effHead.matchAll(/<meta[\s/]+[^<>]*\bhttp-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy)(?=[\s/>])[^<>]*>/gi)].map(([t]) => { const m = t.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i); return m?.[1] ?? m?.[2] ?? ""; }), markup = noComments.replace(/<style\b[^<>]*>[\s\S]*?(?:<\/style>|$)/gi, ""), badCss = (c: string): boolean => /@import\b/i.test(c) || [...c.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))/gi)].some(([, a, b, d]) => !/^\s*(?:data:|#)/i.test(a ?? b ?? d ?? "")) || [...c.matchAll(/\b(?:-(?:webkit|moz)-)?image-set\(([^)]*)\)/gi)].some(([, s]) => [...s!.matchAll(/(?<!type\()(?:"([^"]*)"|'([^']*)')/gi)].some(([, a, b]) => !/^\s*data:/i.test(a ?? b ?? ""))), badSrcset = (s: string): boolean => { for (let i = 0, n = s.length; i < n;) { while (i < n && /[\s,]/.test(s[i]!)) i++; if (i >= n) break; const a = i; while (i < n && !/\s/.test(s[i]!)) i++; let u = s.slice(a, i); if (u.endsWith(",")) u = u.replace(/,+$/, ""); else { let p = 0; while (i < n && (p > 0 || s[i] !== ",")) { if (s[i] === "(") p++; else if (s[i] === ")" && p > 0) p--; i++; } } if (!/^data:/i.test(u)) return true; } return false; };
  !(csps.some(c => /(?:^|;)\s*default-src\s+'none'\s*(?:;|$)/i.test(c)) && csps.some(c => /(?:^|;)\s*form-action\s+'none'\s*(?:;|$)/i.test(c))) && issues.push({ path: "$", code: "ARTIFACT_CSP_MISSING", message: "offline CSP in <head> requires default-src 'none' and form-action 'none'" });
  (csps.some(c => /\b(?:https?|wss?):/i.test(c) || (/\bconnect-src\b/i.test(c) && !/(?:^|;)\s*connect-src\s+'none'\s*(?:;|$)/i.test(c)) || (/\bform-action\b/i.test(c) && !/(?:^|;)\s*form-action\s+'none'\s*(?:;|$)/i.test(c))) || /<form\b/i.test(markup) || /<[^<>]*[\s/]formaction\s*=/i.test(markup)) && issues.push({ path: "$", code: "ARTIFACT_NETWORK_FORBIDDEN", message: "CSP/form forbids network" });
  (/<(?:link|base)\b/i.test(markup) || /<meta\b[^<>]*\bhttp-equiv\s*=\s*(?:"refresh"|'refresh'|refresh)(?=[\s/>])/i.test(markup) || /<script\b[^<>]*[\s/](?:src|(?:xlink:)?href)\s*=/i.test(markup) || /\bfile:\/\//i.test(html) || [...markup.matchAll(/<([a-z][a-z0-9:-]*)\b([^<>]*)>/gi)].some(([, tag, at]) => /[\s/]ping\s*=/i.test(at!) || [...at!.matchAll(/(?<=[\s/])(?:src|data|poster|background|codebase)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)].some(([, a, b, d]) => !/^\s*data:/i.test(a ?? b ?? d ?? "")) || [...at!.matchAll(/(?<=[\s/])srcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)].some(([, a, b, d]) => badSrcset(a ?? b ?? d ?? "")) || (!/^(?:a|area)$/i.test(tag!) && [...at!.matchAll(/(?<=[\s/])(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)].some(([, a, b, d]) => !/^\s*(?:data:|#)/i.test(a ?? b ?? d ?? ""))) || [...at!.matchAll(/(?<=[\s/])style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)].some(([, a, b, d]) => badCss(a ?? b ?? d ?? ""))) || [...noComments.matchAll(/<style\b[^<>]*>([\s\S]*?)(?:<\/style>|$)/gi)].some(([, c]) => badCss(c!))) && issues.push({ path: "$", code: "ARTIFACT_EXTERNAL_RESOURCE", message: "external resource forbidden" });
  return [...html.matchAll(/<script\b(?![^<>]*type=["'](?:application\/json|text\/plain)["'])[^<>]*>([\s\S]*?)(?:<\/script>|$)/gi)].forEach(([, j]) => (/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|serviceWorker)\b/.test(j!) && issues.push({ path: "$", code: "ARTIFACT_NETWORK_FORBIDDEN", message: "network API forbidden" }), /\beval\s*\(|\bnew\s+Function\s*\(|(?<![.\w$])import\s*\(/.test(j!) && issues.push({ path: "$", code: "ARTIFACT_COMPILER_FORBIDDEN", message: "runtime compiler/import forbidden" }))), issues.length ? { ok: false, bytes, issues } : { ok: true, bytes };
}
