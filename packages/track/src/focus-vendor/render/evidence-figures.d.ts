import type { EvidenceSource, FocusDocument, FocusNode } from '../model.js';
export interface VerifiedImage {
    readonly src: string;
    readonly width: number;
    readonly height: number;
}
export interface ImageLimits {
    readonly bytes: number;
    readonly axis: number;
    readonly pixels: number;
}
export interface EvidenceFigure extends VerifiedImage {
    readonly sourceId: string;
    readonly alt: string;
    readonly caption: string;
    readonly number: number;
    readonly anchorId: string;
}
/** Inline diagram figures: larger than thumbnails, still bounded per image and per document. */
export declare const FIGURE_LIMITS: ImageLimits & {
    readonly count: number;
};
/**
 * The one image check shared by thumbnails and diagram figures: embedded PNG/JPEG whose carrier,
 * byte size, SHA-256 and byte-derived dimensions verify (and match any declared dimensions).
 * Anything else returns undefined so the caller keeps the textual citation. No validation path.
 */
export declare function verifiedImage(source: EvidenceSource, limits: ImageLimits): VerifiedImage | undefined;
/**
 * Diagram figures by section id: every citation with an `image` locator in a `diagram` section,
 * in citationRefs order, once per source, up to the per-document cap. Derived at render time only;
 * no byte is added to the canonical document.
 */
export declare function diagramFigures(doc: FocusDocument): ReadonlyMap<string, readonly EvidenceFigure[]>;
/** Figures for one section; empty unless it is a diagram citing verified image sources. */
export declare function sectionFigures(doc: FocusDocument, node: FocusNode): readonly EvidenceFigure[];
