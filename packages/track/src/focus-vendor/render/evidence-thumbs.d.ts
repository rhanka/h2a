import type { FocusDocument } from '../model.js';
export interface Thumbnail {
    readonly sourceId: string;
    readonly src: string;
    readonly alt: string;
    readonly caption: string;
    readonly width: number;
    readonly height: number;
}
/**
 * Report-mode thumbnails per evidence group (R2/R3): only embedded PNG/JPEG whose SHA-256, signature and
 * byte-derived dimensions verify; anything else, or over budget, stays a textual citation. No validation path.
 */
export declare function evidenceThumbnails(doc: FocusDocument): ReadonlyMap<string, readonly Thumbnail[]>;
