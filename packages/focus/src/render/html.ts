/**
 * HTML renderer (Focus-M1 L1) — MANDATORY surface.
 *
 * Renders a `FocusDocument` to an HTML string. Read-only FocusSnapshot:
 * affordances appear as DISABLED metadata; diagrams fall back to a `<pre>` block (no diagram
 * adapter). Markdown prose is converted via the host-supplied `renderMarkdown` hook (NO `marked`
 * dep, NO mdast core); the full document HTML is run through the host `sanitizeHtml` hook before
 * emission. The renderer core owns structure only; hosts own sanitization/styling.
 */

import { renderProse, renderInlineProse, escapeProse as escapeHtml } from "./prose.js";
import type { ProseLengthOptions } from "../validation/index.js";
import { preparePresentation } from "./presentation.js";
import { evidenceIndex, bibliography, reportAnnexes } from './evidence.js';
import { validateThemeCss, validateThemeId } from "./theme.js";

import type {
  Affordance,
  AmendmentStep,
  FocusDocument,
  FocusNode,
  SectionInput,
} from "../model.js";
import type { HtmlRenderHooks } from "./hooks.js";
import type { FocusDossierLabels } from "./presentation.js";

/** Optional configuration for {@link renderHtml}. */
export interface HtmlRenderOptions {
  readonly proseLimits?: ProseLengthOptions;
  /** Which side of the seal the document is read from; defaults to `authoring`. */
  readonly mode?: import("../validation/index.js").ValidationMode;
  /** Validated CSS text inlined into `<style data-focus-theme>` after base styles. */
  readonly themeCss?: string;
  /** Optional theme identifier set as `data-theme="<id>"` on the root `<article>`. */
  readonly themeId?: string;
  /** Optional labels replacing the renderer's owner-request heading default. */
  readonly labels?: FocusDossierLabels;
}

const renderInputsAndCriterion = (
  inputs: readonly SectionInput[] | undefined,
  completionCriterion: string | undefined,
): string => {
  const parts: string[] = [];
  if (inputs?.length) {
    const items = inputs
      .map(
        (inp) =>
          `<li><span class="focus-input-label">${escapeHtml(inp.label ?? inp.ref)}</span> <code>${escapeHtml(inp.ref)}</code></li>`,
      )
      .join("");
    parts.push(`<ul class="focus-inputs">${items}</ul>`);
  }
  if (completionCriterion !== undefined) {
    parts.push(
      `<p class="focus-completion-criterion">${escapeHtml(completionCriterion)}</p>`,
    );
  }
  return parts.join("");
};

const renderQuestion = (
  q: Extract<FocusNode, { kind: "question" }>,
): string => {
  const parts = [
    `<p class="focus-q"><strong>Q:</strong> ${escapeHtml(q.question)} <em>(${escapeHtml(q.state)})</em></p>`,
  ];
  if (q.context !== undefined) parts.push(`<div class="focus-context">${renderProse(q.context)}</div>`);
  if (q.readingTimeMinutes !== undefined) parts.push(`<p class="focus-reading-time">Reading time: ${q.readingTimeMinutes} min</p>`);
  if (q.recommendedAnswer !== undefined) {
    parts.push(
      `<p class="focus-preco">préco: ${renderInlineProse(q.recommendedAnswer)}</p>`,
    );
  }
  if (q.answer !== undefined) {
    parts.push(`<p class="focus-answer">answer: ${renderInlineProse(q.answer)}</p>`);
  }
  const extra = renderInputsAndCriterion(q.inputs, q.completionCriterion);
  if (extra !== "") parts.push(extra);
  return `<section class="focus-question">${parts.join("")}</section>`;
};

const renderOptionSet = (
  s: Extract<FocusNode, { kind: "optionSet" }>,
): string => {
  const head =
    s.title !== undefined
      ? `<h3>Options — ${escapeHtml(s.title)}</h3>`
      : "<h3>Options</h3>";
  const items = s.options.map((o) => {
    const comment =
      o.annotationComment !== undefined
        ? ` <span class="focus-option-comment">— ${renderInlineProse(o.annotationComment)}</span>`
        : "";
    const body =
      o.body !== undefined
        ? `<div class="focus-option-body">${renderInlineProse(o.body)}</div>`
        : "";
    return `<li class="focus-option" data-annotation="${escapeHtml(o.annotation)}"><strong>${escapeHtml(o.label)}</strong><p class="focus-consequence">${renderInlineProse(o.consequence ?? "")}</p>${comment}${body}</li>`;
  });
  return `<section class="focus-optionset">${head}<ul>${items.join("")}</ul></section>`;
};

const renderAmendmentTrace = (steps: readonly AmendmentStep[]): string => {
  if (steps.length === 0) {
    return `<section class="focus-amendment-trace"><h3>Amendment trace</h3><p><em>(none)</em></p></section>`;
  }
  const items = steps.map(
    (st) =>
      `<li><code>${escapeHtml(st.at)}</code> <strong>${escapeHtml(st.author)}</strong> — ${escapeHtml(st.summary)}</li>`,
  );
  return `<section class="focus-amendment-trace"><h3>Amendment trace</h3><ol>${items.join("")}</ol></section>`;
};

const renderDiagram = (
  d: Extract<FocusNode, { kind: "diagram" }>,
): string =>
  d.source !== undefined
    ? `<figure class="focus-diagram" data-syntax="${escapeHtml(d.syntax)}"><figcaption>${escapeHtml(d.alt)}</figcaption><pre><code class="language-${escapeHtml(d.syntax)}">${escapeHtml(d.source)}</code></pre></figure>`
    : `<figure class="focus-diagram" data-render-component="${escapeHtml(d.renderComponent)}" data-source-ref="${escapeHtml(d.sourceRef)}"><figcaption>${escapeHtml(d.alt)}</figcaption><pre><code>${escapeHtml(d.renderComponent)}: ${escapeHtml(d.sourceRef)}</code></pre></figure>`;

const renderNode = (node: FocusNode, hooks: HtmlRenderHooks): string => {
  switch (node.kind) {
    case "prose":
      return `<section class="focus-prose">${hooks.renderMarkdown(node.markdown)}${renderInputsAndCriterion(node.inputs, node.completionCriterion)}</section>`;
    case "question":
      return renderQuestion(node);
    case "optionSet":
      return renderOptionSet(node);
    case "outcome":
      return `<section class="focus-outcome" data-modality="${escapeHtml(node.modality)}"><h3>Outcome (${escapeHtml(node.modality)})</h3>${renderProse(node.statement)}</section>`;
    case "amendmentTrace":
      return renderAmendmentTrace(node.steps);
    case "diagram":
      return renderDiagram(node);
    case "image":
      // Rendering is a later increment: the section renders its reading contract, never bytes.
      return `<figure class="focus-image" data-source-id="${escapeHtml(node.sourceId)}"><figcaption>${escapeHtml(node.caption)}</figcaption><p>${escapeHtml(node.alt)}</p></figure>`;
  }
};

const renderAffordances = (affordances: readonly Affordance[]): string => {
  if (affordances.length === 0) return "";
  const items = affordances.map(
    (a) =>
      `<li class="focus-affordance" data-affordance="${escapeHtml(a.name)}" data-target="${escapeHtml(a.targetRef)}" aria-disabled="true"><del>${escapeHtml(a.label)}</del> <span class="focus-affordance-meta">${escapeHtml(a.name)} → ${escapeHtml(a.targetRef)} (disabled)</span></li>`,
  );
  return `<section class="focus-affordances"><h3>Affordances (read-only snapshot)</h3><ul>${items.join("")}</ul></section>`;
};

/** Render a decision-dossier document to a sanitized HTML string. */
export const renderHtml = (
  doc: FocusDocument,
  hooks: HtmlRenderHooks = { renderMarkdown: renderProse, sanitizeHtml: html => html },
  options: HtmlRenderOptions = {},
): string => {
  const themeId = options.themeId !== undefined ? validateThemeId(options.themeId) : undefined;
  const themeCss = options.themeCss !== undefined ? validateThemeCss(options.themeCss) : undefined;
  doc = preparePresentation(doc, options.proseLimits, { mode: options.mode });
  const r = doc.readability!;
  const readability = `<section class="focus-readability"><h2>${escapeHtml(options.labels?.requestHeading ?? "Owner request")}</h2><blockquote>${escapeHtml(r.ownerRequestQuote!)}</blockquote>` +
    `<h2>Stakes</h2>${renderProse(r.stakes!)}<p>Reading budget: ${r.readingBudgetMinutes} min (${escapeHtml(r.stakesLevel!)} stakes)</p>` +
    (r.glossary?.length ?
      `<style>@media print { .focus-glossary { color: #000; background: #fff; } .focus-glossary::details-content { display: block; content-visibility: visible; } }</style>` +
      `<details class="focus-glossary"><summary>Glossary (${r.glossary.length} ${r.glossary.length === 1 ? 'term' : 'terms'})</summary><dl>${r.glossary.map((entry) => `<dt id="glossary-${escapeHtml(encodeURIComponent(entry.term))}">${escapeHtml(entry.term)}</dt><dd>${escapeHtml(entry.definition)}</dd>`).join("")}</dl></details>` : "") + "</section>";
  const header =
    `<header class="focus-header"><h1>${escapeHtml(doc.title)}</h1>` +
    `<p class="focus-meta">subject: ${escapeHtml(doc.subject)} · ref: <code>${escapeHtml(doc.ref)}</code> · cursor: <code>${escapeHtml(doc.cursor)}</code></p></header>`;

  const entries = bibliography(doc);
  const calls = (refs: readonly string[] = []) => refs.map(id => {
    const entry = entries.find(e => e.citation.id === id);
    return entry ? `<sup><a class="focus-citation" href="#${entry.anchorId}" aria-label="Source ${entry.number}">[${entry.number}]</a></sup>` : '';
  }).join('');
  const sections = doc.sections.map((node) => renderNode(node, hooks) + calls(node.citationRefs) +
    (node.kind === 'optionSet' ? node.options.map(o => o.citationRefs?.length
      ? `<p>${escapeHtml(o.label)} ${calls(o.citationRefs)}</p>` : '').join('') : '')).join("");
  const linked = new Set<string>();
  const sources = entries.length ? `<section class="focus-sources" aria-label="Sources"><h2>Sources</h2><ol>${entries.map(e => {
    const first = !linked.has(e.source.id); linked.add(e.source.id);
    return `<li id="${e.anchorId}">${escapeHtml(e.citation.label)} · ${escapeHtml(e.source.title)} · ${escapeHtml(e.location)}` +
      (first ? ` · <a href="data:application/octet-stream;base64,${escapeHtml(e.source.data)}" download="evidence-${escapeHtml(e.source.id.replace(/[^a-zA-Z0-9._-]/g, '_'))}">Télécharger</a>` : '') + `</li>`;
  }).join('')}</ol></section>` : '';
  const amendment = renderAmendmentTrace(doc.amendmentTrace);
  const affordances = renderAffordances(doc.interactions);
  const themeAttr = themeId !== undefined ? ` data-theme="${escapeHtml(themeId)}"` : "";
  const themeStyle = themeCss !== undefined ? `<style data-focus-theme>${themeCss}</style>` : "";

  const html =
    `<article class="focus-document" data-ref="${escapeHtml(doc.ref)}"${themeAttr}>` +
    header +
    readability +
    sections +
    amendment +
    affordances +
    sources +
    (evidenceIndex(doc) ? `<section class="focus-evidence"><pre>${escapeHtml(evidenceIndex(doc))}</pre></section>` : '') +
    reportAnnexes(doc, 'html') +
    themeStyle +
    "</article>";

  return hooks.sanitizeHtml(html);
};
