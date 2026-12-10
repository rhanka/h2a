import type { ValidationIssue } from './index.js';
export declare class EvidenceError extends Error {
    readonly issue: ValidationIssue;
    constructor(issue: ValidationIssue);
}
export declare const fail: (path: string, code: string, message: string) => never;
export declare function record(value: unknown, path: string, required: readonly string[], optional?: readonly string[]): Record<string, unknown>;
export declare function text(value: unknown, path: string, allowEmpty?: boolean): string;
export declare function array(value: unknown, path: string): unknown[];
export declare const strings: (value: unknown, path: string) => string[];
/** The decoded markup when the bytes sniff as an `<svg` XML root, else undefined. */
export declare function svgText(bytes: Uint8Array): string | undefined;
/** Inert SVG only: no script, foreignObject, inline handler, javascript: or remote http(s) reference. */
export declare function isSafeSvg(markup: string): boolean;
export declare function imageDimensions(bytes: Uint8Array, media: string): [number, number] | undefined;
