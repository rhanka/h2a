/**
 * HTML renderer (Focus-M1 L1) — MANDATORY surface.
 *
 * Renders a `FocusDocument` to an HTML string. Read-only FocusSnapshot:
 * affordances appear as DISABLED metadata; diagrams fall back to a `<pre>` block (no diagram
 * adapter). Markdown prose is converted via the host-supplied `renderMarkdown` hook (NO `marked`
 * dep, NO mdast core); the full document HTML is run through the host `sanitizeHtml` hook before
 * emission. The renderer core owns structure only; hosts own sanitization/styling.
 */
import type { ProseLengthOptions } from "../validation/index.js";
import type { FocusDocument } from "../model.js";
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
/** Render a decision-dossier document to a sanitized HTML string. */
export declare const renderHtml: (doc: FocusDocument, hooks?: HtmlRenderHooks, options?: HtmlRenderOptions) => string;
