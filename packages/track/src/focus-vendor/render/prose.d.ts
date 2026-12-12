type ProseBlock = {
    kind: "heading";
    level: number;
    text: string;
} | {
    kind: "paragraph";
    text: string;
} | {
    kind: "list";
    ordered: boolean;
    start: number;
    items: string[][];
} | {
    kind: "table";
    columns: string[];
    rows: string[][];
};
/** The portable Markdown subset. The gate and both offline renderers use these same boundaries. */
export declare function parseProse(markdown: string): ProseBlock[];
export declare const escapeProse: (s: string) => string;
/** Raster-only inline image gate shared by every renderer and the build-time host inliner. */
export declare const INLINE_IMAGE_MAX_BYTES: number;
/** Mime sniffed from magic bytes only; the declared type is never trusted. */
export declare const sniffInlineImageMime: (bytes: Uint8Array) => string | undefined;
/** Refusal reason for bytes that are not a bounded raster image, or undefined when they pass (SVG refused entirely). */
export declare function inlineRasterImageProblem(bytes: Uint8Array, expected: string, source: string): string | undefined;
export type InlinePart = {
    kind: "text" | "strong" | "code";
    text: string;
} | {
    kind: "link" | "image";
    text: string;
    href: string;
};
/** Only the visible label counts. The portable page allows web links and local anchors.
 * Images render only from inline raster `data:image/...;base64` URIs whose bytes pass the
 * raster gate above (built by the host from local files); any other source stays visible
 * alt text and is never fetched. */
export declare function inlineParts(text: string): InlinePart[];
export declare const visibleInlineText: (s: string) => string;
export declare function renderInlineProse(text: string): string;
export declare function renderProse(markdown: string): string;
export {};
