/** Portable dossier adapter. Focus owns the document and the presentation gate. */
import { readFileSync, writeFileSync, realpathSync, statSync, mkdtempSync, openSync, closeSync, fsyncSync, renameSync, rmSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  FOCUS_THEME_MAX_CSS_BYTES,
  extractRootThemeCustomProperties,
  validateThemeCss,
  validateThemeId,
} from '@sentropic/focus';
import type { ProseLengthOptions } from '@sentropic/focus/validate';
import type { DiagramNode, FocusDocument, OptionSetNode, QuestionNode } from '@sentropic/focus';
import {
  buildDerivedFileEntry,
  buildFocusArtifactManifest,
  buildFocusViewsDocument,
  canonicalJsonString,
  rendererManifestDigest,
  validateFocusArtifactManifest,
  validateFocusViewsDocument,
  type FocusArtifactManifest,
  type FocusDiagramDerivedEntry,
  type FocusManifestFileEntry,
  type FocusManifestRenderer,
  type FocusManifestValidator,
} from '@sentropic/focus/artifact';

// Generated directly from the Focus validation and artifact gate sources.
const { assertFocusForPresentation, assertFocusArtifact, checkFocusArtifact } =
  await import(new URL('../focus-kit/validator.mjs', import.meta.url).href) as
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
const { resolveDiagramScene, drawDiagram, DIAGRAM_RENDERER } = await import(new URL('../focus-kit/diagram-views.mjs', import.meta.url).href) as {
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

/** YAML plain scalar when safe, otherwise a double-quoted scalar (JSON string syntax is valid YAML). */
export function yamlScalar(value: string): string {
  const plain = /^[A-Za-z0-9_][A-Za-z0-9 ._\/:+\\-]*$/.test(value)
    && !/\s$/.test(value) && !/:\s/.test(value) && !/:$/.test(value)
    && !/^(?:true|false|null|~|yes|no|on|off)$/i.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value);
  return value === '' ? '""' : plain ? value : JSON.stringify(value);
}

export interface FocusDecisionYamlEntry { readonly id: string; readonly choice: string; readonly note: string }

/** The owner decisions block copied from a rendered dossier: one entry per question, in document order. */
export function buildDecisionsYaml(dossierId: string, answeredAt: string, entries: readonly FocusDecisionYamlEntry[]): string {
  return [
    `dossier: ${yamlScalar(dossierId)}`,
    `answeredAt: ${yamlScalar(answeredAt)}`,
    'decisions:',
    ...entries.flatMap(entry => [`  - id: ${yamlScalar(entry.id)}`, `    choice: ${yamlScalar(entry.choice)}`, `    note: ${yamlScalar(entry.note)}`]),
  ].join('\n');
}

interface FocusDecisionQuestion {
  readonly id: string;
  readonly sets: readonly string[];
  readonly options: readonly string[];
}

function decisionQuestions(document: FocusDocument): FocusDecisionQuestion[] {
  const sets = document.sections.filter((s): s is OptionSetNode => s.kind === 'optionSet');
  return document.sections.filter((s): s is QuestionNode => s.kind === 'question').map(question => ({
    id: question.id,
    sets: sets.filter(s => s.questionId === question.id).map(s => s.id),
    options: sets.filter(s => s.questionId === question.id).flatMap(s => s.options.map(o => o.id)),
  }));
}

/**
 * Per-question owner notes and the global YAML copy block, appended to every decision-mode
 * rendering (document and artifact, Svelte and Vue). The bundle's own comment field stays the
 * shared state when present; the inline script marks it instead of duplicating it, and only
 * creates a field where the bundle rendered none. No external resource: the script runs in a
 * frame whose CSP allows inline scripts.
 */
export function buildDecisionNotesBlock(document: FocusDocument): string {
  const questions = decisionQuestions(document);
  if (questions.length === 0) return '';
  const initial = buildDecisionsYaml(document.ref, '', questions.map(q => ({ id: q.id, choice: 'sans-reponse', note: '' })));
  const config = jsonForHtml({ dossier: document.ref, questions });
  const script = `(function () {
  var cfg = ${config};
  var yaml = document.querySelector('[data-focus-decisions-yaml]');
  if (!yaml) return;
  var status = document.querySelector('[data-focus-yaml-status]');
  var notes = new Map(), choices = new Map(), optionQuestion = new Map();
  cfg.questions.forEach(function (q) { q.options.forEach(function (o) { optionQuestion.set(o, q.id); }); });
  function scalar(v) {
    if (v === '') return '""';
    var plain = /^[A-Za-z0-9_][A-Za-z0-9 ._\\/:+\\-]*$/.test(v) && !/\\s$/.test(v) && !/:\\s/.test(v) && !/:$/.test(v)
      && !/^(?:true|false|null|~|yes|no|on|off)$/i.test(v) && !/^-?\\d+(?:\\.\\d+)?$/.test(v);
    return plain ? v : JSON.stringify(v);
  }
  function localIso() {
    var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
    var off = -d.getTimezoneOffset(), sign = off >= 0 ? '+' : '-'; off = Math.abs(off);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + sign + p(Math.floor(off / 60)) + ':' + p(off % 60);
  }
  function renderYaml() {
    var lines = ['dossier: ' + scalar(cfg.dossier), 'answeredAt: ' + scalar(localIso()), 'decisions:'];
    cfg.questions.forEach(function (q) {
      lines.push('  - id: ' + scalar(q.id), '    choice: ' + scalar(choices.get(q.id) || 'sans-reponse'), '    note: ' + scalar(notes.get(q.id) || ''));
    });
    yaml.value = lines.join('\\n');
  }
  function noteFields() { return Array.prototype.slice.call(document.querySelectorAll('[data-focus-note]')); }
  function ensureNotes() {
    cfg.questions.forEach(function (q) {
      var host = null, i;
      for (i = q.sets.length - 1; i >= 0 && !host; i--) host = document.getElementById(q.sets[i]);
      if (!host) host = document.getElementById(q.id);
      if (!host) return;
      if (noteFields().some(function (el) { return el.getAttribute('data-focus-note') === q.id; })) return;
      var existing = host.querySelector('textarea[id="comment-' + q.id + '"]');
      if (existing) { existing.setAttribute('data-focus-note', q.id); if (existing.value) notes.set(q.id, existing.value); return; }
      var label = document.createElement('label');
      label.className = 'focus-decision-note'; label.textContent = 'Note pour ' + q.id + ' (facultatif) ';
      var ta = document.createElement('textarea');
      ta.rows = 2; ta.maxLength = 600;
      ta.placeholder = 'Précisez votre réponse en une phrase.';
      ta.setAttribute('data-focus-note', q.id);
      if (notes.has(q.id)) ta.value = notes.get(q.id);
      label.appendChild(ta);
      host.appendChild(label);
    });
  }
  function scanChoices() {
    var changed = false;
    document.querySelectorAll('.option-card[aria-pressed="true"]').forEach(function (b) {
      var qid = optionQuestion.get(b.id);
      if (qid && choices.get(qid) !== b.id) { choices.set(qid, b.id); changed = true; }
    });
    return changed;
  }
  document.addEventListener('input', function (e) {
    var t = e.target;
    if (!(t instanceof HTMLTextAreaElement)) return;
    var qid = t.getAttribute('data-focus-note');
    if (!qid) { var m = /^comment-(.+)$/.exec(t.id || ''); if (m) qid = m[1]; else return; }
    notes.set(qid, t.value);
    noteFields().forEach(function (other) {
      if (other !== t && other.getAttribute('data-focus-note') === qid && other.value !== t.value) {
        other.value = t.value;
        if (other.id.indexOf('comment-') === 0) other.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    renderYaml();
  });
  new MutationObserver(function () { ensureNotes(); if (scanChoices()) renderYaml(); })
    .observe(document.body, { attributes: true, attributeFilter: ['aria-pressed', 'class'], childList: true, subtree: true });
  var copyBtn = document.querySelector('[data-focus-yaml-copy]');
  if (copyBtn) copyBtn.addEventListener('click', async function () {
    renderYaml();
    try { await navigator.clipboard.writeText(yaml.value); if (status) status.textContent = 'YAML copié.'; }
    catch (err) { yaml.focus(); yaml.select(); if (status) status.textContent = 'Texte sélectionné. Appuyez sur Ctrl+C ou ⌘C pour copier.'; }
  });
  ensureNotes();
  scanChoices();
  renderYaml();
})();`;
  return `<section class="focus-decisions-yaml" aria-label="Décisions au format YAML" style="border-top:1px solid #999;padding-block:1rem">`
    + `<p><strong>Décisions — copie globale (YAML)</strong></p>`
    + `<textarea data-focus-decisions-yaml readonly rows="${Math.min(3 + 3 * questions.length, 18)}" style="width:100%;font-family:monospace" aria-label="Décisions au format YAML">${escapeHtml(initial)}</textarea>`
    + `<button type="button" data-focus-yaml-copy>Copier le YAML</button>`
    + `<p data-focus-yaml-status aria-live="polite"></p></section>`
    + `<script>${script}</script>`;
}

export interface FocusBuildOptions {
  /** Host settings for the main text and explanatory annexes. */
  readonly proseLimits?: ProseLengthOptions;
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
  readonly html: string;
  readonly warnings: readonly string[];
}

export interface FocusReleaseBundleOptions extends FocusBuildOptions {
  /** Whether to emit the standalone/fragment HTML output (`true` when writing local `.html`). */
  readonly includeHtml?: boolean;
  /** Whether to assemble the `focus-dossier/1` release JSONs (`dossier.json`, `focus.manifest.json`, `views.json`). */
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
}

export interface FocusReleaseBundleOutcome {
  readonly html?: string;
  readonly warnings: readonly string[];
  readonly artifact?: FocusReleaseArtifactBundle;
}

import { extractFocusRefusals, type FocusExtractedRefusal } from './runtime/mcp/focus-refusals.js';
export { extractFocusRefusals, type FocusExtractedRefusal } from './runtime/mcp/focus-refusals.js';

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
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

  let inputDocument: FocusDocument;
  let canonicalDocumentDigest: string;
  let canonicalDocumentJson = '';
  let checkedBindingName = '';
  try {
    if (includeArtifact) {
      const checked = checkFocusArtifact(
        input,
        { previousManifest: options.previousManifest, readabilityOptions: { proseLimits: options.proseLimits } }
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
      const artifactChecked = assertFocusArtifact(input, { maxDocumentBytes: null, skipReadability: true });
      inputDocument = artifactChecked.document;
      canonicalDocumentDigest = artifactChecked.documentDigest;
    }
  } catch (error) {
    // The shared validator owns `focus.figure-presence` and raises DecisionDossierValidationError,
    // whose message wraps every issue. A caller of the build branches on the blocking rule as
    // `code` + `message`, so a figure refusal is re-raised as that single rule, unwrapped.
    const issues = (error as { issues?: readonly { code: string; message: string }[] }).issues;
    const figure = issues?.find(issue => issue.code === 'missing_figure_section');
    if (figure !== undefined) {
      const err = new Error(figure.message);
      (err as unknown as { code: string }).code = figure.code;
      (err as unknown as { issues: unknown }).issues = issues;
      throw err;
    }
    if (issues?.length) (error as unknown as { code: string }).code = issues[0]!.code;
    throw error;
  }

  const diagramSections = inputDocument.sections.filter(section => section.kind === 'diagram');
  // Contract invariant `focus.figure-presence` is enforced by the shared semantic validator
  // (`packages/focus`), not here: the build, `h2a focus check` and the portable validator must
  // agree on the same dossier, so the rule has exactly one home.
  const warnings: string[] = [];
  const diagrams: Record<string, FocusDiagramDrawing> = Object.create(null);
  const viewDiagrams: Record<string, FocusDiagramDerivedEntry> = Object.create(null);
  const sections = new Map<string, DiagramNode>();
  for (const section of diagramSections) {
    sections.set(section.id, { ...section, scene: resolveDiagramScene(section) } as DiagramNode);
  }
  const document = assertFocusForPresentation({
    ...inputDocument,
    sections: inputDocument.sections.map(section => (section.kind === 'diagram' && section.source !== undefined ? sections.get(section.id) : undefined) ?? section),
  }, { proseLimits: options.proseLimits });
  // Blocking: a refused or degraded drawing stops the build before any output is written.
  for (const section of diagramSections) {
    const { drawing, entry } = drawDiagram(sections.get(section.id) as DiagramNode);
    diagrams[section.id] = drawing;
    if (includeArtifact) viewDiagrams[section.id] = entry;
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
  } else if (includeHtml || includeArtifact) {
    manifest = JSON.parse(readAsset('renderer-manifest.json'));
    if (includeHtml) renderer = readAsset('renderer.html');
  }

  let finalHtml: string | undefined;
  if (includeHtml) {
    if (!renderer.includes('<!--FOCUS_PAYLOAD-->') || !renderer.includes('<!--FOCUS_TITLE-->')) throw new Error('Invalid Focus renderer asset; rebuild the kit');
    const build = {
      increment: manifest.increment,
      formats: manifest.formats,
      capabilities: manifest.capabilities,
      rendererVersion: manifest.rendererVersion,
      validatorVersion: manifest.validatorVersion,
      documentDigest: canonicalDocumentDigest,
      envelopeSha256: digest(JSON.stringify(document)),
      rendererSha256: digest(renderer),
      validatorSha256: digest(validatorText),
    };
    const payload = `<script type="application/json" data-focus-document>${jsonForHtml({ document, diagrams, build, target,
        ...(options.proseLimits ? { proseLimits: options.proseLimits } : {}),
        ...(backend === 'vue' ? { mode: options.mode ?? 'decision' } : {}) })}</script>`;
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
    const reportPresentation = options.mode === 'report' || (document as { readonly kind?: string }).kind === 'report';
    if (!reportPresentation) {
      const notesBlock = buildDecisionNotesBlock(document);
      if (notesBlock !== '') {
        if (!html.includes('</body>')) throw new Error('Invalid Focus renderer asset: missing </body>');
        html = html.replace('</body>', () => `${notesBlock}</body>`);
      }
    }
    if (target === 'artifact') {
      finalHtml = toArtifactFragment(html, themeId, themeStyleBlocks, payload);
    } else {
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
      finalHtml = html;
    }
  }

  let artifact: FocusReleaseArtifactBundle | undefined;
  if (includeArtifact) {
    const htmlAssetName = backend === 'vue' ? 'renderer-vue.html' : 'renderer.html';
    const htmlAssetText = includeHtml ? renderer : readAsset(htmlAssetName);
    const diagramViewsText = readAsset('diagram-views.mjs');
    const rendererFiles: FocusManifestFileEntry[] = [
      { path: htmlAssetName, digest: `sha256:${digest(htmlAssetText)}`, bytes: Buffer.byteLength(htmlAssetText, 'utf8') },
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
    if (Object.keys(viewDiagrams).length > 0) {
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

    const manifestDoc = buildFocusArtifactManifest({
      document: inputDocument,
      renderer: rendererSpec,
      validator: validatorSpec,
      generator: generatorSpec,
      derived,
      ...(options.previousManifest !== undefined ? { previousManifest: options.previousManifest as FocusArtifactManifest } : {}),
      createdAt: options.createdAt ?? new Date().toISOString(),
    });
    const manifestCheck = validateFocusArtifactManifest(manifestDoc);
    if (!manifestCheck.ok) {
      const err = new Error(`invalid focus.manifest.json: ${manifestCheck.issues.map((i) => `${i.path} ${i.code}: ${i.message}`).join('; ')}`);
      (err as unknown as { issues: unknown }).issues = manifestCheck.issues;
      throw err;
    }

    artifact = {
      bindingName: checkedBindingName,
      documentDigest: canonicalDocumentDigest,
      documentJson: canonicalDocumentJson,
      manifestJson: canonicalJsonString(manifestDoc),
      ...(viewsJson !== undefined ? { viewsJson } : {}),
    };
  }

  return {
    ...(finalHtml !== undefined ? { html: finalHtml } : {}),
    warnings,
    ...(artifact !== undefined ? { artifact } : {}),
  };
}

export function buildFocusDossierWithDiagnostics(input: unknown, options: FocusBuildOptions = {}): FocusBuildOutcome {
  const outcome = buildFocusReleaseBundle(input, { ...options, includeHtml: true, includeArtifact: false });
  return {
    html: outcome.html!,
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
  const buildOptions: { renderer?: 'svelte' | 'vue'; mode?: 'decision' | 'report'; target?: 'document' | 'artifact'; themeId?: string; themeCss?: string } = {};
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
