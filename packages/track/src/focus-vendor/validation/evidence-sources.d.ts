import type { EvidenceSource } from '../model.js';
import type { ValidationIssue } from './index.js';
export declare const isTextSource: (media: string) => boolean;
/** One decode per source: contractual codes plus the full metadata verdict every consumer reuses. */
export interface ImageVerdict {
    readonly codes: readonly string[];
    readonly bytes: Uint8Array | undefined;
    readonly dimensions: readonly [number, number] | undefined;
    readonly metadata: boolean;
    readonly digest: boolean;
    readonly valid: boolean;
}
export declare function imageVerdict(s: Record<string, unknown>): ImageVerdict;
export interface ImageSourcePass {
    readonly issues: readonly ValidationIssue[];
    readonly valid: ReadonlySet<string>;
    readonly known: ReadonlySet<string>;
    readonly imageIndexes: ReadonlySet<number>;
    readonly byIndex: ReadonlyMap<number, ImageVerdict>;
}
/** The single source-validation pass: image sources are identified by media type, by an image-section reference, or by image metadata, decoded once, and judged once. */
export declare function checkImageSources(value: unknown): ImageSourcePass;
export declare function checkSources(value: unknown, register: (id: string, path: string) => void, pre?: ReadonlyMap<number, ImageVerdict>): {
    sources: EvidenceSource[];
    lineCounts: Map<string, number>;
};
