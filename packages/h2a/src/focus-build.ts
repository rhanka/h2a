/** Portable dossier adapter. Focus owns the document and the presentation gate. */
import { readFileSync, writeFileSync, realpathSync, statSync, mkdtempSync, openSync, closeSync, fsyncSync, renameSync, rmSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  FOCUS_THEME_MAX_CSS_BYTES,
  composeDecisionDossier, isReportDocument,
  extractRootThemeCustomProperties,
  validateThemeCss,
  validateThemeId,
} from '@sentropic/focus';
import type { ApprovedContractSnapshot, AssetInventory, ProseLengthOptions } from '@sentropic/focus/validate';
import type { DiagramNode, FocusDocument, FocusDossierLabels } from '@sentropic/focus';
import {
  buildDerivedFileEntry,
  buildFocusArtifactManifest,
  buildFocusViewsDocument,
  canonicalJsonString, checkStandaloneArtifact,
  rendererManifestDigest,
  validateFocusArtifactManifest,
  validateFocusViewsDocument,
  type FocusArtifactManifest,
  type FocusDiagramDerivedEntry,
  type FocusManifestFileEntry,
  type FocusManifestRenderer,
  type FocusManifestValidator,
} from '@sentropic/focus/artifact';

// Synchronous: cm-injections loads this module with require(), which refuses
// a module graph that uses top-level await.
const requireKit = createRequire(import.meta.url);
// Generated directly from the Focus validation and artifact gate sources.
const { assertFocusForPresentation, assertFocusArtifact, checkFocusArtifact } =
  requireKit(fileURLToPath(new URL('../focus-kit/validator.mjs', import.meta.url))) as
    typeof import('@sentropic/focus/validate') & Pick<typeof import('@sentropic/focus/artifact'), 'assertFocusArtifact' | 'checkFocusArtifact'>;

/** One diagram drawn by the DS `renderDossierDiagramSvg` (narrow phone layout and wide layout). */
export interface FocusDiagramDrawingVariant {
  readonly width: number;
  readonly expandedSvg: string;
  readonly foldedSvg?: string;
  readonly foldedWidth?: number;
}
export interface FocusDiagramDrawing {
  readonly narrow: FocusDiagramDrawingVariant;
  readonly wide: FocusDiagramDrawingVariant;
}

// Every diagram is drawn at build time by the DS renderDossierDiagramSvg pinned in the kit; the
// gates refuse a generic-card fallback, a missing narrow view and DS refusals (label overflow,
// workflow family guard), naming the section. No other diagram engine is used.
const { resolveDiagramScene, drawDiagram, DIAGRAM_RENDERER } = requireKit(fileURLToPath(new URL('../focus-kit/diagram-views.mjs', import.meta.url))) as {
  resolveDiagramScene: (section: DiagramNode) => Readonly<Record<string, unknown>>;
  drawDiagram: (section: DiagramNode) => { readonly drawing: FocusDiagramDrawing; readonly entry: FocusDiagramDerivedEntry };
  DIAGRAM_RENDERER: { readonly name: string; readonly entry: string; readonly version: string };
};
export const FOCUS_DIAGRAM_RENDERER = DIAGRAM_RENDERER;

const kit = new URL('../focus-kit/', import.meta.url);
const readAsset = (name: string): string => readFileSync(new URL(name, kit), 'utf8');
export function readFocusTemplateJson(kind: 'dossier' | 'evidence'): unknown {
  return JSON.parse(readAsset(kind === 'evidence' ? 'dossier.evidence.template.json' : 'dossier.template.json')) as unknown;
}
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const jsonForHtml = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Longest label the renderer accepts: a heading read aloud, not a paragraph. */
const FOCUS_LABEL_MAX_CHARS = 120;

/** Host-owned dossier labels, defined by `@sentropic/focus` and consumed here. */
export type { FocusDossierLabels } from '@sentropic/focus';

/** Keep a supplied label bounded and non-empty; the heading is spoken, not decorated. */
function normalizeFocusLabels(labels: FocusDossierLabels): FocusDossierLabels {
  if (typeof labels !== 'object' || labels === null || Array.isArray(labels)) {
    throw new Error('Invalid Focus dossier labels');
  }
  if (labels.requestHeading === undefined) return {};
  if (typeof labels.requestHeading !== 'string') {
    throw new Error('Focus dossier label requestHeading must be a non-empty string');
  }
  const heading = labels.requestHeading.trim();
  if (heading.length === 0) throw new Error('Focus dossier label requestHeading must be a non-empty string');
  if (heading.length > FOCUS_LABEL_MAX_CHARS) {
    throw new Error(`Focus dossier label requestHeading exceeds ${FOCUS_LABEL_MAX_CHARS} characters`);
  }
  return { requestHeading: heading };
}

export interface FocusBuildOptions {
  /** Host settings for the main text and explanatory annexes. */
  readonly proseLimits?: ProseLengthOptions;
  /** Optional labels replacing the renderer's French defaults. */
  readonly labels?: FocusDossierLabels;
  /** Host-owned opt-in. Dossier fields cannot select executable code. */
  readonly renderer?: 'svelte' | 'vue';
  /** Report is a read-only presentation of the same validated dossier. */
  readonly mode?: 'decision' | 'report';
  /**
   * Output shell. `document` (default) emits the full standalone HTML document
   * for `file://` use, with the offline CSP meta in `<head>`. `artifact`
   * emits a shell-safe fragment (`<title>` + `<style>` + body content, no
   * doctype/html/head/body): claude.ai artifacts wrap pages in their own shell,
   * where a nested document shell breaks rendering and the CSP meta in `<body>`
   * is ignored. The artifact host owns the CSP; see docs/focus/portable-dossiers.md.
   */
  readonly target?: 'document' | 'artifact';
  /** Validated theme CSS text inlined into `<style data-focus-theme>` after base styles. */
  readonly themeCss?: string;
  /** Optional theme identifier set as `data-theme="<id>"` on the document root. */
  readonly themeId?: string;
  /** Dossier file directory for relative markdown images (inlined at build time, never fetched). */
  readonly imageBaseDir?: string;
  readonly contractSnapshot?: ApprovedContractSnapshot; readonly assetInventory?: AssetInventory;
}

/**
 * Shell-safe fragment for artifact publishing: `<title>` + `<style>` + body content.
 *
 * Publishing hosts do not index `head` children, so the fragment keeps the build provenance
 * (`build.rendererVersion`, `documentDigest`, …) as the `data-focus-document` payload script that
 * sits inside the body it already carries. A published page therefore stays verifiably built by
 * this kit instead of being a hand-written page.
 */
function toArtifactFragment(html: string, themeId?: string, themeStyleBlocks = '', payload?: string): string {
  const titleStart = html.indexOf('<title>'), titleEnd = html.indexOf('</title>');
  const headEnd = html.indexOf('</head>');
  const styleStart = html.indexOf('<style>');
  const styleEnd = headEnd >= 0 ? html.lastIndexOf('</style>', headEnd) : html.indexOf('</style>');
  const bodyStart = headEnd >= 0 ? html.indexOf('<body>', headEnd) : -1;
  const bodyEnd = html.lastIndexOf('</body>');
  if ([titleStart, titleEnd, headEnd, styleStart, styleEnd, bodyStart, bodyEnd].some(i => i < 0) ||
    !(titleStart < titleEnd && titleEnd < styleStart && styleStart < styleEnd && styleEnd < headEnd && headEnd < bodyStart && bodyStart < bodyEnd)) {
    throw new Error('Invalid Focus renderer asset for artifact target; rebuild the kit');
  }
  const buildFragment = (content: string) => {
    const wrapped = themeId !== undefined ? `<div data-theme="${escapeHtml(themeId)}">${content}</div>` : content;
    return `${html.slice(titleStart, titleEnd + '</title>'.length)}\n${html.slice(styleStart, styleEnd + '</style>'.length)}${themeStyleBlocks}\n${wrapped}`;
  };
  const body = html.slice(bodyStart + '<body>'.length, bodyEnd);
  // The build splices the payload into the body itself, at the head of the mount the bundle reads:
  // appending it after the body instead would be too late for that bundle.
  if (payload !== undefined && !body.includes(payload)) {
    throw new Error('Invalid Focus renderer asset: the build payload is not in the body; rebuild the kit');
  }
  return buildFragment(body);
}

export interface FocusBuildOutcome {
  readonly html: string; readonly bytes: number;
  readonly warnings: readonly string[];
}

export interface FocusReleaseBundleOptions extends FocusBuildOptions {
  /** Whether to emit the standalone/fragment HTML output (`true` when writing local `.html`). */
  readonly includeHtml?: boolean;
  /** Assemble the dossier, manifest, decision composition and optional diagram views. */
  readonly includeArtifact?: boolean;
  /** Optional prior `focus.manifest.json` object for R3/R4 revision verification. */
  readonly previousManifest?: unknown;
  /** Optional ISO-8601 timestamp override for manifest revision metadata (tests). */
  readonly createdAt?: string;
}

export interface FocusReleaseArtifactBundle {
  readonly bindingName: string;
  readonly documentDigest: string;
  readonly documentJson: string;
  readonly manifestJson: string;
  readonly viewsJson?: string;
  readonly compositionJson?: string;
}

interface FocusRenderDiagram {
  readonly semantic: FocusDiagramDerivedEntry['scene'];
  readonly variants: {
    readonly narrow: { readonly frame: 'narrow'; readonly svg: FocusDiagramDrawingVariant; readonly conformance: 'passed' };
    readonly wide: { readonly frame: 'wide'; readonly svg: FocusDiagramDrawingVariant; readonly conformance: 'passed';
      readonly view: FocusDiagramDerivedEntry['views'] };
  };
}

export interface FocusRenderBundle {
  readonly contract: 'focus-render/1';
  readonly document: FocusDocument;
  readonly documentDigest: string;
  readonly labels?: FocusDossierLabels;
  readonly theme: {
    readonly tokens: Readonly<Record<string, string>>;
    readonly fontFamily: string;
    readonly themeCss?: string;
    readonly themeId?: string;
  };
  readonly build: {
    readonly increment: string; readonly formats: readonly number[]; readonly capabilities: readonly string[];
    readonly rendererVersion: string; readonly validatorVersion: string;
    readonly documentDigest: string; readonly envelopeSha256: string;
    readonly rendererSha256: string; readonly validatorSha256: string;
  };
  readonly warnings: readonly string[];
  readonly diagrams: Readonly<Record<string, FocusRenderDiagram>>;
  readonly target: 'document' | 'artifact';
  readonly mode?: FocusBuildOptions['mode'];
  readonly proseLimits?: ProseLengthOptions;
}

export interface FocusReleaseBundleOutcome {
  readonly renderBundle: FocusRenderBundle;
  readonly html?: string; readonly htmlBytes?: number;
  readonly warnings: readonly string[];
  readonly artifact?: FocusReleaseArtifactBundle;
}

import { inlineLocalImages } from './focus-inline-images.js';
import { extractFocusRefusals, type FocusExtractedRefusal } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/focus-refusals';
export { extractFocusRefusals, type FocusExtractedRefusal } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/focus-refusals';

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// Entropic light is the kit's parity baseline. Read the pinned CSS as data, without executing browser code.
function lightThemeTokens(): Readonly<Record<string, string>> {
  const vendor = new URL('../vendor/design-system-elements/', import.meta.url);
  const { files } = JSON.parse(readFileSync(new URL('manifest.json', vendor), 'utf8'));
  const path = Object.keys(files).find(name => /^dist\/browser\/chunks\/entropic-[\w-]+\.js$/.test(name));
  if (!path) throw new Error('Missing Entropic theme');
  const source = readFileSync(new URL(path, vendor), 'utf8');
  const light = source.match(/\[data-st-theme="entropic"\]\s*\{([^}]*)\}/)?.[1];
  if (!light || digest(source) !== files[path].sha256) throw new Error('Entropic theme integrity mismatch');
  const tokens = Object.fromEntries([...light.matchAll(/(--st-[\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value]));
  if (!tokens['--st-font-sans']) throw new Error('Missing Entropic font stack');
  return Object.freeze(tokens);
}

// Only unconditional root declarations have a static value. Preserve all validated CSS for the browser.
function rootThemeTokens(css: string, themeId?: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  let depth = 0, parentheses = 0, root = false, statement = '';
  // Keep strings intact, including quoted font names and data URLs containing declaration separators.
  const parts = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^{};()/"']+|./g;
  for (const [part] of css.matchAll(parts)) {
    if (part.startsWith('/*')) continue;
    if (part === '(') parentheses++;
    if (part === ')') parentheses--;
    if (parentheses || !['{', '}', ';'].includes(part)) {
      statement += part;
      continue;
    }
    if (part === '{') {
      if (depth === 0) root = extractRootThemeCustomProperties(statement + '{--st-probe:1}', themeId).length > 0;
      depth++;
    } else {
      if (root && depth === 1) {
        const declaration = /^\s*(--st-[\w-]+)\s*:\s*([\s\S]+)$/.exec(statement);
        if (declaration) tokens[declaration[1]] = declaration[2].trim().replace(/\s*!important$/i, '');
      }
      if (part === '}') depth--;
    }
    statement = '';
  }
  return tokens;
}

let lightTokens: Readonly<Record<string, string>> | undefined;
function resolveFocusTheme(themeCss?: string, themeId?: string): FocusRenderBundle['theme'] {
  const base = lightTokens ??= lightThemeTokens();
  const tokens = themeCss ? { ...base, ...rootThemeTokens(themeCss, themeId) } : base;
  return { themeCss, themeId, tokens, fontFamily: tokens['--st-font-sans'] };
}

export function buildFocusReleaseBundle(
  input: unknown,
  options: FocusReleaseBundleOptions = {}
): FocusReleaseBundleOutcome {
  const includeHtml = options.includeHtml !== false;
  const includeArtifact = options.includeArtifact === true;
  const backend = options.renderer ?? 'svelte';
  if (!['svelte', 'vue'].includes(backend)) throw new Error('Unknown Focus renderer');
  if (options.mode !== undefined && !['decision', 'report'].includes(options.mode)) throw new Error('Unknown Focus presentation mode');
  if (backend !== 'vue' && options.mode === 'report') throw new Error('Report presentation requires the opt-in Vue renderer');
  const target = options.target ?? 'document';
  if (!['document', 'artifact'].includes(target)) throw new Error('Unknown Focus build target');
  const themeId = options.themeId !== undefined ? validateThemeId(options.themeId) : undefined;
  const themeCss = options.themeCss !== undefined ? validateThemeCss(options.themeCss) : undefined;
  const labels = options.labels !== undefined ? normalizeFocusLabels(options.labels) : undefined;
  // Inline local markdown images BEFORE every check and digest below, so the validated
  // document, its canonical digest and the emitted payload agree byte for byte.
  const documentInput = inlineLocalImages(input, options.imageBaseDir);

  let inputDocument: FocusDocument;
  let canonicalDocumentDigest: string;
  let canonicalDocumentJson = '';
  let checkedBindingName = '';
  try {
    if (includeArtifact) {
      const checked = checkFocusArtifact(
        documentInput,
        { previousManifest: options.previousManifest, readabilityOptions: { proseLimits: options.proseLimits }, contractSnapshot: options.contractSnapshot, assetInventory: options.assetInventory }
      );
      if (!checked.ok) {
        const summary = checked.issues.map((i) => `${i.path} ${i.code}: ${i.message}`).join('; ');
        const err = new Error(`invalid DecisionDossierDocument: ${summary}`);
        (err as unknown as { issues: unknown }).issues = checked.issues;
        throw err;
      }
      inputDocument = checked.document;
      canonicalDocumentDigest = checked.documentDigest;
      canonicalDocumentJson = checked.canonicalJson;
      checkedBindingName = checked.bindingName;
    } else {
      // Refuse closed-schema, R2/R5/R6 anchor, doc.ref and bindingName violations before interpreting
      // diagram references, and compute the canonical documentDigest BEFORE any section enrichment.
      // BLOCKED(FA-H1 step 4): enforcing the 1 048 576-byte ceiling inside buildFocusDossier contradicts
      // frozen CI tests in .github/workflows/focus-dossier.yml:
      //   - packages/h2a/focus-kit/test/evidence-browser.test.mjs:122 (8 122 984 bytes via evidence-harness.mjs:13)
      //   - packages/h2a/focus-kit/test/evidence-performance-browser.test.mjs:19-32 (> 30 MB large corpus & 1 596 479-byte doubled corpus, SHA-256 frozen in fixtures/evidence-performance-policy.v1.json)
      // Stopped here without deciding the design; checkFocusArtifact / h2a focus check / h2a_focus_check enforce 1 048 576 bytes by default.
      const artifactChecked = assertFocusArtifact(documentInput, { maxDocumentBytes: null, skipReadability: true, contractSnapshot: options.contractSnapshot, assetInventory: options.assetInventory });
      inputDocument = artifactChecked.document;
      canonicalDocumentDigest = artifactChecked.documentDigest;
    }
  } catch (error) {
    const issues = (error as { issues?: readonly { code: string }[] }).issues;
    if (issues?.length) (error as unknown as { code: string }).code = issues[0]!.code;
    throw error;
  }

  const diagramSections = inputDocument.sections.filter(section => section.kind === 'diagram');
  const warnings: string[] = [];
  const diagrams: Record<string, FocusRenderDiagram> = Object.create(null);
  const sections = new Map<string, DiagramNode>();
  for (const section of diagramSections) {
    sections.set(section.id, { ...section, scene: resolveDiagramScene(section) } as DiagramNode);
  }
  const presentationInput = 'schemaVersion' in inputDocument && inputDocument.schemaVersion === 2.1 ? inputDocument : {
    ...inputDocument,
    sections: inputDocument.sections.map(section => (section.kind === 'diagram' && section.source !== undefined ? sections.get(section.id) : undefined) ?? section),
  };
  const document = assertFocusForPresentation(presentationInput, { proseLimits: options.proseLimits, contractSnapshot: options.contractSnapshot, assetInventory: options.assetInventory });
  // Blocking: a refused or degraded drawing stops the build before any output is written.
  for (const section of diagramSections) {
    const { drawing, entry } = drawDiagram(sections.get(section.id) as DiagramNode);
    // The pinned kit returns DS views only for wide. Both SVG layouts passed its drawing gates.
    diagrams[section.id] = {
      semantic: entry.scene,
      variants: {
        narrow: { frame: 'narrow', svg: drawing.narrow, conformance: 'passed' },
        wide: { frame: 'wide', svg: drawing.wide, view: entry.views, conformance: 'passed' },
      },
    };
  }

  let renderer = '';
  let manifest: Record<string, any> = {};
  const validatorText = readAsset('validator.mjs');
  if (backend === 'vue') {
    try { renderer = readAsset('renderer-vue.html'); manifest = JSON.parse(readAsset('renderer-vue-manifest.json')); }
    catch { throw new Error('Vue renderer unavailable: the qualified DS dependency closure and portable assets must be supplied before activation'); }
    if (manifest.backend !== 'vue' || manifest.html !== digest(renderer) || manifest.validator !== digest(validatorText)) {
      throw new Error('Vue renderer integrity mismatch');
    }
  } else {
    manifest = JSON.parse(readAsset('renderer-manifest.json'));
    renderer = readAsset('renderer.html');
  }

  const renderBundle: FocusRenderBundle = {
    contract: 'focus-render/1', document, documentDigest: canonicalDocumentDigest, diagrams, warnings, labels,
    theme: resolveFocusTheme(themeCss, themeId), target, proseLimits: options.proseLimits,
    mode: backend === 'vue' ? options.mode ?? 'decision' : undefined,
    build: {
      increment: manifest.increment,
      formats: manifest.formats,
      capabilities: manifest.capabilities,
      rendererVersion: manifest.rendererVersion,
      validatorVersion: manifest.validatorVersion,
      documentDigest: canonicalDocumentDigest,
      envelopeSha256: digest(JSON.stringify(document)),
      rendererSha256: digest(renderer),
      validatorSha256: digest(validatorText),
    },
  };

  let finalHtml: string | undefined, htmlBytes: number | undefined;
  if (includeHtml) {
    finalHtml = renderFocusHtml(renderBundle, renderer);
    const sc = target === 'document' ? checkStandaloneArtifact(finalHtml) : { ok: true as const, bytes: Buffer.byteLength(finalHtml, 'utf8') };
    if (!sc.ok) throw new Error(`Standalone Focus artifact failed offline check: ${sc.issues.map(i => `${i.code}: ${i.message}`).join('; ')}`); else htmlBytes = sc.bytes;
  }

  let artifact: FocusReleaseArtifactBundle | undefined;
  if (includeArtifact) {
    const htmlAssetName = backend === 'vue' ? 'renderer-vue.html' : 'renderer.html';
    const diagramViewsText = readAsset('diagram-views.mjs');
    const rendererFiles: FocusManifestFileEntry[] = [
      { path: htmlAssetName, digest: `sha256:${renderBundle.build.rendererSha256}`, bytes: Buffer.byteLength(renderer, 'utf8') },
      { path: 'validator.mjs', digest: `sha256:${digest(validatorText)}`, bytes: Buffer.byteLength(validatorText, 'utf8') },
      { path: 'diagram-views.mjs', digest: `sha256:${digest(diagramViewsText)}`, bytes: Buffer.byteLength(diagramViewsText, 'utf8') },
    ];
    const staticDigest = rendererManifestDigest(manifest as Readonly<Record<string, unknown>>);
    const rendererSpec: FocusManifestRenderer = {
      name: backend === 'vue' ? '@sentropic/h2a-focus-kit-vue' : '@sentropic/h2a-focus-kit',
      version: typeof manifest.rendererVersion === 'string' && manifest.rendererVersion.length > 0 ? manifest.rendererVersion : readPackageVersion(),
      entry: htmlAssetName,
      digest: staticDigest,
      files: rendererFiles,
      capabilities: Array.isArray(manifest.capabilities)
        ? manifest.capabilities.filter((cap): cap is string => typeof cap === 'string')
        : [],
    };
    const validatorSpec: FocusManifestValidator = {
      name: '@sentropic/focus',
      version: typeof manifest.validatorVersion === 'string' && manifest.validatorVersion.length > 0 ? manifest.validatorVersion : '0.6.0',
      digest: `sha256:${digest(validatorText)}`,
    };
    const generatorSpec = {
      name: '@sentropic/h2a',
      version: readPackageVersion(),
    };

    let viewsJson: string | undefined;
    const derived = [] as ReturnType<typeof buildDerivedFileEntry>[];
    if (diagramSections.length > 0) {
      const viewDiagrams = Object.fromEntries(Object.entries(renderBundle.diagrams).map(([id, { semantic, variants }]) =>
        [id, { scene: semantic, views: variants.wide.view }]));
      const viewsDoc = buildFocusViewsDocument({
        documentDigest: canonicalDocumentDigest,
        rendererDigest: staticDigest,
        diagrams: viewDiagrams,
      });
      const viewsCheck = validateFocusViewsDocument(viewsDoc, {
        documentDigest: canonicalDocumentDigest,
        rendererDigest: staticDigest,
      });
      if (!viewsCheck.ok) {
        const err = new Error(`invalid derived views.json: ${viewsCheck.issues.map((i) => `${i.path} ${i.code}: ${i.message}`).join('; ')}`);
        (err as unknown as { issues: unknown }).issues = viewsCheck.issues;
        throw err;
      }
      viewsJson = canonicalJsonString(viewsDoc);
      derived.push(buildDerivedFileEntry('views.json', viewsDoc, 'application/json'));
    }

    const composition = isReportDocument(inputDocument) ? undefined : composeDecisionDossier(inputDocument);
    if (composition) derived.push(buildDerivedFileEntry('composition.json', composition, 'application/json'));
    const manifestDoc = buildFocusArtifactManifest({
      document: inputDocument,
      renderer: rendererSpec,
      validator: validatorSpec,
      generator: generatorSpec,
      derived,
      ...(options.previousManifest !== undefined ? { previousManifest: options.previousManifest as FocusArtifactManifest } : {}),
      createdAt: options.createdAt ?? new Date().toISOString(),
    });
    const manifestJson = canonicalJsonString(manifestDoc), manifestCheck = validateFocusArtifactManifest(manifestJson, { document: inputDocument });
    if (!manifestCheck.ok) {
      const err = new Error(`invalid focus.manifest.json: ${manifestCheck.issues.map((i) => `${i.path} ${i.code}: ${i.message}`).join('; ')}`);
      (err as unknown as { issues: unknown }).issues = manifestCheck.issues;
      throw err;
    }

    artifact = {
      bindingName: checkedBindingName,
      documentDigest: canonicalDocumentDigest,
      documentJson: canonicalDocumentJson,
      manifestJson,
      ...(composition && { compositionJson: canonicalJsonString(composition) }),
      ...(viewsJson !== undefined ? { viewsJson } : {}),
    };
  }

  return {
    ...(finalHtml !== undefined ? { html: finalHtml, htmlBytes } : {}),
    renderBundle, warnings: renderBundle.warnings,
    ...(artifact !== undefined ? { artifact } : {}),
  };
}

function renderFocusHtml(bundle: FocusRenderBundle, renderer: string): string {
  if (!renderer.includes('<!--FOCUS_PAYLOAD-->') || !renderer.includes('<!--FOCUS_TITLE-->')) throw new Error('Invalid Focus renderer asset; rebuild the kit');
  const { document, build, target, labels, proseLimits, mode, theme: { themeId, themeCss } } = bundle;
  const diagrams = Object.fromEntries(Object.entries(bundle.diagrams).map(([id, { variants }]) =>
    [id, { narrow: variants.narrow.svg, wide: variants.wide.svg }]));
  const payload = `<script type="application/json" data-focus-document>${jsonForHtml({ document, diagrams, build, target,
      ...(proseLimits ? { proseLimits } : {}),
      ...(labels !== undefined ? { labels } : {}),
      ...(mode !== undefined ? { mode } : {}) })}</script>`;
  let html = renderer.replace('<!--FOCUS_TITLE-->', () => escapeHtml(document.title))
    .replace('<!--FOCUS_PAYLOAD-->', () => payload);
  if (themeId !== undefined && !html.includes('<html lang="fr">')) {
    throw new Error('Invalid Focus renderer asset: missing root <html> element');
  }
  let themeStyleBlocks = '';
  if (themeCss !== undefined) {
    const rootProps = extractRootThemeCustomProperties(themeCss, themeId);
    const bridgeSelector = themeId !== undefined ? `[data-theme="${themeId}"] [data-st-theme]` : ':root [data-st-theme]';
    const bridgeStyle = rootProps.length > 0
      ? `<style data-focus-theme-bridge>${bridgeSelector}{${rootProps.map(prop => `${prop}:inherit`).join(';')}}</style>`
      : '';
    themeStyleBlocks = `${bridgeStyle}<style data-focus-theme>${themeCss}</style>`;
  }
  if (target === 'artifact') {
    return toArtifactFragment(html, themeId, themeStyleBlocks, payload);
  }
  if (themeId !== undefined) {
    html = html.replace('<html lang="fr">', () => `<html lang="fr" data-theme="${escapeHtml(themeId)}">`);
  }
  if (themeStyleBlocks !== '') {
    const headCloseIndex = html.indexOf('</head>');
    if (headCloseIndex < 0) {
      throw new Error('Invalid Focus renderer asset: missing </head>');
    }
    html = `${html.slice(0, headCloseIndex)}${themeStyleBlocks}${html.slice(headCloseIndex)}`;
  }
  return html;
}

export function buildFocusDossierWithDiagnostics(input: unknown, options: FocusBuildOptions = {}): FocusBuildOutcome {
  const outcome = buildFocusReleaseBundle(input, { ...options, includeHtml: true, includeArtifact: false });
  return {
    html: outcome.html!, bytes: outcome.htmlBytes!,
    warnings: outcome.warnings,
  };
}

export function buildFocusDossier(input: unknown, options: FocusBuildOptions = {}): string {
  return buildFocusDossierWithDiagnostics(input, options).html;
}

/** Same-directory atomic rename is the only write point; failures preserve the previous file. */
export function writeFocusArtifactFile(output: string, content: string): void {
  const staging = mkdtempSync(join(dirname(output), '.focus-build-'));
  try {
    const pending = join(staging, 'artifact'), fd = openSync(pending, 'wx', 0o600);
    try { writeFileSync(fd, content, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(pending, output);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

function runFocusCheckSubcommand(args: readonly string[], streams: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream }): number {
  const usage = 'Usage: h2a focus check <dossier.json> [--previous-manifest <manifest.json>]\n';
  if (args.includes('--help') || args.includes('-h')) { streams.stdout.write(usage); return 0; }
  const input = args[1];
  if (!input || input.startsWith('-')) { streams.stderr.write(usage); return 2; }
  let previousManifestPath: string | undefined;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === '--previous-manifest') {
      const value = args[++i];
      if (previousManifestPath !== undefined || !value || value.startsWith('-')) { streams.stderr.write(usage); return 2; }
      previousManifestPath = value;
    } else {
      streams.stderr.write(usage); return 2;
    }
  }
  try {
    const document = JSON.parse(readFileSync(resolve(input), 'utf8')) as unknown;
    const previousManifest = previousManifestPath !== undefined
      ? JSON.parse(readFileSync(resolve(previousManifestPath), 'utf8')) as unknown
      : undefined;
    const result = checkFocusArtifact(document, previousManifest !== undefined ? { previousManifest } : undefined);
    if (!result.ok) {
      const error = `invalid DecisionDossierDocument: ${result.issues.map(i => `${i.path} ${i.code}: ${i.message}`).join('; ')}`;
      streams.stdout.write(`${JSON.stringify({ ok: false, error, refusals: result.issues })}\n`);
      streams.stderr.write(`h2a focus check: ${error}\n`);
      return 1;
    }
    streams.stdout.write(`${JSON.stringify({
      ok: true,
      documentType: result.documentType,
      schemaId: result.schemaId,
      bindingName: result.bindingName,
      documentDigest: result.documentDigest,
      bytes: result.bytes,
      anchors: result.anchors,
      retiredRefs: result.retiredRefs,
      revisionSeq: result.revisionSeq,
    })}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    streams.stdout.write(`${JSON.stringify({ ok: false, error: message, refusals: [{ code: 'invalid_json', message }] })}\n`);
    streams.stderr.write(`h2a focus check: ${message}\n`);
    return 1;
  }
}

export function runFocusBuildCli(args: readonly string[], streams = { stdout: process.stdout, stderr: process.stderr }): number {
  const usage = 'Usage: h2a focus build <dossier.json> -o <file.html> [--renderer svelte|vue] [--mode decision|report] [--target document|artifact] [--theme-css <path>] [--theme-id <id>]\n       h2a focus check <dossier.json> [--previous-manifest <manifest.json>]\n       h2a focus template [--evidence] -o <dossier.json>\n';
  if (args[0] === 'check') return runFocusCheckSubcommand(args, streams);
  if (args.includes('--help') || args.includes('-h')) { streams.stdout.write(usage); return 0; }
  const template = args[0] === 'template';
  const buildOptions: { renderer?: 'svelte' | 'vue'; mode?: 'decision' | 'report'; target?: 'document' | 'artifact'; themeId?: string; themeCss?: string; imageBaseDir?: string } = {};
  let themeCssPath: string | undefined;
  if (!template) {
    const parsed: { renderer?: 'svelte' | 'vue'; mode?: 'decision' | 'report'; target?: 'document' | 'artifact'; themeCssPath?: string; themeId?: string } = {};
    const remaining: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (flag === '--renderer' || flag === '--mode' || flag === '--target' || flag === '--theme-css' || flag === '--theme-id') {
        const key = flag === '--renderer' ? 'renderer'
          : flag === '--mode' ? 'mode'
          : flag === '--target' ? 'target'
          : flag === '--theme-css' ? 'themeCssPath'
          : 'themeId';
        const value = args[++i];
        if (parsed[key] !== undefined || !value || value.startsWith('-')) { streams.stderr.write(usage); return 2; }
        if (key === 'renderer' || key === 'mode' || key === 'target') {
          const allowed = key === 'renderer' ? ['svelte', 'vue'] : key === 'mode' ? ['decision', 'report'] : ['document', 'artifact'];
          if (!allowed.includes(value)) { streams.stderr.write(usage); return 2; }
        }
        Object.assign(parsed, { [key]: value });
      } else remaining.push(flag);
    }
    themeCssPath = parsed.themeCssPath;
    if (parsed.renderer !== undefined) buildOptions.renderer = parsed.renderer;
    if (parsed.mode !== undefined) buildOptions.mode = parsed.mode;
    if (parsed.target !== undefined) buildOptions.target = parsed.target;
    if (parsed.themeId !== undefined) buildOptions.themeId = parsed.themeId;
    args = remaining;
  }
  const evidenceTemplate = template && args[1] === '--evidence';
  if (evidenceTemplate) args = [args[0], ...args.slice(2)];
  const offset = template ? 1 : 2;
  if ((!template && args[0] !== 'build') || args.length !== offset + 2 || !['-o', '--output'].includes(args[offset]) || !args[offset + 1] || args[offset + 1].startsWith('-') || (!template && args[1].startsWith('-'))) {
    streams.stderr.write(usage); return 2;
  }
  try {
    const output = resolve(args[offset + 1]);
    if (!template) {
      let existingOutput = output;
      try { existingOutput = realpathSync(output); } catch { /* New output file. */ }
      if (realpathSync(args[1]) === existingOutput) throw new Error('Output must differ from the input dossier');
      if (themeCssPath !== undefined) {
        const resolvedCss = resolve(themeCssPath);
        const cssRealPath = realpathSync(resolvedCss);
        if (cssRealPath === existingOutput) throw new Error('Output must differ from the theme CSS file');
        const cssStat = statSync(cssRealPath);
        if (!cssStat.isFile()) throw new Error(`Theme CSS path is not a regular file: ${themeCssPath}`);
        if (cssStat.size > FOCUS_THEME_MAX_CSS_BYTES) {
          throw new Error(`Theme CSS exceeds maximum size of ${FOCUS_THEME_MAX_CSS_BYTES} bytes (256 KiB): got ${cssStat.size} bytes.`);
        }
        buildOptions.themeCss = readFileSync(cssRealPath, 'utf8');
      }
    }
    let html: string;
    let warnings: readonly string[] = [];
    if (template) {
      html = readAsset(evidenceTemplate ? 'dossier.evidence.template.json' : 'dossier.template.json');
    } else {
      buildOptions.imageBaseDir = dirname(resolve(args[1]));
      const outcome = buildFocusDossierWithDiagnostics(JSON.parse(readFileSync(args[1], 'utf8')), buildOptions);
      html = outcome.html;
      warnings = outcome.warnings;
    }
    writeFocusArtifactFile(output, html);
    for (const warning of warnings) {
      streams.stderr.write(`h2a focus build: warning: ${warning}\n`);
    }
    streams.stdout.write(template ? `Focus template: ${output}\n` : `Focus dossier validated; portable HTML: ${output}\n`);
    return 0;
  } catch (error) {
    streams.stderr.write(`h2a focus ${args[0]}: ${(error as Error).message}\n`); return 1;
  }
}
