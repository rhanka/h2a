import type { ValidationIssue } from './index.js';
export class EvidenceError extends Error {
  constructor(readonly issue: ValidationIssue) { super(issue.message); }
}
export const fail = (path: string, code: string, message: string): never => {
  throw new EvidenceError({ path, code, message });
};
export function record(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'invalid_evidence', 'Expected a closed object');
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (![...required, ...optional].includes(key)) fail(`${path}.${key}`, 'invalid_evidence', 'Unknown evidence field');
  for (const key of required) if (!Object.hasOwn(obj, key)) fail(`${path}.${key}`, 'invalid_evidence', 'Missing evidence field');
  return obj;
}
export function text(value: unknown, path: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) fail(path, 'invalid_evidence', 'Expected a non-empty string');
  return value as string;
}
export function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'invalid_evidence', 'Expected an array');
  return value as unknown[];
}
export const strings = (value: unknown, path: string): string[] => array(value, path).map((v, i) => text(v, `${path}[${i}]`));
/** The decoded markup when the bytes sniff as an `<svg` XML root, else undefined. */
export function svgText(bytes: Uint8Array): string | undefined {
  try {
    const markup = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/^\uFEFF/, '');
    return /^\s*(?:<\?xml[\s\S]*?\?>)?\s*(?:<!--[\s\S]*?-->)?\s*<svg(?=[\s>])/i.test(markup) ? markup : undefined;
  } catch { return undefined; }
}
/** Inert SVG only: no script, foreignObject, inline handler, javascript: or remote http(s) reference. */
export function isSafeSvg(markup: string): boolean {
  // A namespace URI is an inert identifier that is never fetched, so xmlns is dropped before the scan.
  const scanned = markup.replace(/\bxmlns(?::[\w-]+)?\s*=\s*("[^"]*"|'[^']*')/gi, '');
  return !/<script\b|<foreignobject\b|javascript:|\son[\w-]+\s*=|https?:|\bhref\s*=\s*["']\s*\/\//i.test(scanned);
}
export function imageDimensions(bytes: Uint8Array, media: string): [number, number] | undefined {
  const u32 = (n: number): number => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(n);
  const ascii = (o: number, n: number): string => String.fromCharCode(...bytes.slice(o, o + n));
  if (media === 'image/png') {
    if (bytes.length >= 33 && [137,80,78,71,13,10,26,10].every((v, i) => bytes[i] === v)
      && u32(8) === 13 && u32(12) === 0x49484452) return [u32(16), u32(20)];
  } else if (media === 'image/gif') {
    if (bytes.length >= 10 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6)))
      return [bytes[6] | (bytes[7] << 8), bytes[8] | (bytes[9] << 8)];
  } else if (media === 'image/webp') {
    if (bytes.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
      const kind = ascii(12, 4), le24 = (o: number): number => bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
      if (kind === 'VP8X') return [le24(24) + 1, le24(27) + 1];
      if (kind === 'VP8L' && bytes[20] === 0x2f)
        return [(bytes[21] | ((bytes[22] & 0x3f) << 8)) + 1, ((bytes[22] >> 6) | (bytes[23] << 2) | ((bytes[24] & 0xf) << 10)) + 1];
      if (kind === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)
        return [(bytes[26] | (bytes[27] << 8)) & 0x3fff, (bytes[28] | (bytes[29] << 8)) & 0x3fff];
    }
  } else if (media === 'image/svg+xml') {
    // A vector has no pixel header: its intrinsic size is the root viewBox or width/height, when present.
    const tag = /<svg\b[^>]*>/i.exec(svgText(bytes) ?? '')?.[0] ?? '';
    const box = /\bviewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i.exec(tag);
    if (box !== null && Number(box[1]) > 0 && Number(box[2]) > 0) return [Number(box[1]), Number(box[2])];
    const w = /\bwidth\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i.exec(tag), h = /\bheight\s*=\s*["']\s*([0-9.]+)(?:px)?\s*["']/i.exec(tag);
    if (w !== null && h !== null) return [Number(w[1]), Number(h[1])];
  } else if (media === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216) {
    let i = 2;
    while (i + 4 < bytes.length && bytes[i] === 255) {
      const marker = bytes[i + 1], size = (bytes[i + 2] << 8) | bytes[i + 3];
      if (size < 2 || i + 2 + size > bytes.length) break;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && size >= 8)
        return [(bytes[i + 7] << 8) | bytes[i + 8], (bytes[i + 5] << 8) | bytes[i + 6]];
      i += size + 2;
    }
  }
  return undefined;
}
