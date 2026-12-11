/**
 * Build-time inlining of local images referenced from dossier body markdown: authors write
 * `![alt text](capture.png)` next to the dossier file; each file is read once, verified by
 * magic bytes (never extension), size-capped and replaced with a `data:` URI so portable
 * HTML stays offline. External URLs are never fetched, absolute paths and escapes are
 * refused, SVG must carry no script/handler/external reference, alt text is required.
 */
import { readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { resolve, sep } from 'node:path';

/** Maximum size of one inlined local image (2 MiB of original bytes). */
export const FOCUS_LOCAL_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

const IMAGE_REF = /!\[([^\]\n]*)\]\(([^\s)]+)\)/g;
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/;
const SVG_MIME = 'image/svg+xml';
const fail = (message: string): never => { throw new Error(`Focus dossier image: ${message}`); };
const asciiAt = (bytes: Uint8Array, text: string, offset = 0): boolean =>
  bytes.length >= offset + text.length && text.split('').every((c, i) => bytes[offset + i] === c.charCodeAt(0));
const mustRead = <T>(read: () => T, src: string): T => {
  try { return read(); } catch { return fail(`local image "${src}" cannot be read next to the dossier`); }
};

/** Raster type from magic bytes only; the file extension is never trusted. */
function sniffRaster(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (asciiAt(bytes, 'GIF87a') || asciiAt(bytes, 'GIF89a')) return 'image/gif';
  if (asciiAt(bytes, 'RIFF') && asciiAt(bytes, 'WEBP', 8)) return 'image/webp';
  return undefined;
}

/** Require an `<svg>` root and refuse script, handlers and external references. */
function svgCheck(bytes: Uint8Array, source: string): void {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return fail(`"${source}" is not a PNG, JPEG, GIF or WebP image by magic bytes and not valid UTF-8 SVG text`); }
  const rest = text.replace(/^\uFEFF/, '').trimStart()
    .replace(/^<\?xml[\s\S]*?\?>/, '').trimStart()
    .replace(/^<!--[\s\S]*?-->/, '').trimStart()
    .replace(/^<!doctype[^>]*>/i, '').trimStart()
    .replace(/^<!--[\s\S]*?-->/, '').trimStart();
  if (!/^<svg[\s>]/i.test(rest)) fail(`"${source}" is not a PNG, JPEG, GIF or WebP image by magic bytes and not an SVG document rooted at <svg>`);
  const lower = text.toLowerCase();
  if (/<\s*(script|iframe|object|embed|foreignobject|form|base|link|meta)\b/.test(lower)
    || /\son[a-z0-9_-]*\s*=/.test(lower) || lower.includes('javascript:') || lower.includes('<!entity') || lower.includes('@import')) {
    fail(`SVG "${source}" carries script, handlers or external references and is refused`);
  }
  const refs = [...text.matchAll(/\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi),
    ...text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)]
    .map(m => (m[1] ?? m[2] ?? m[3] ?? '').trim());
  for (const ref of refs) {
    const value = ref.toLowerCase();
    if (value && !value.startsWith('#') && !value.startsWith('data:image/')) {
      fail(`SVG "${source}" references an external resource ("${ref.slice(0, 80)}") and is refused`);
    }
  }
}

/** Verify bytes against an expected mime (or sniff any supported type); return the real mime. */
function checkBytes(bytes: Uint8Array, expected: string, source: string): string {
  if (bytes.length > FOCUS_LOCAL_IMAGE_MAX_BYTES) fail(`"${source}" exceeds the ${FOCUS_LOCAL_IMAGE_MAX_BYTES}-byte inline image limit`);
  const sniffed = sniffRaster(bytes);
  if (sniffed) {
    if (expected !== 'any' && sniffed !== expected) return fail(`"${source}" declares ${expected} but its bytes are ${sniffed}`);
    return sniffed;
  }
  if (expected !== 'any' && expected !== SVG_MIME) return fail(`"${source}" is not a PNG, JPEG, GIF or WebP image by magic bytes`);
  svgCheck(bytes, source);
  return SVG_MIME;
}

function readLocalImage(src: string, realBase: string): Uint8Array {
  let rel = src;
  try { rel = decodeURIComponent(src); } catch { /* Keep the raw reference. */ }
  const target = resolve(realBase, rel);
  const stat: Stats = mustRead(() => statSync(target), src);
  if (!stat.isFile()) fail(`local image "${src}" is not a regular file`);
  if (stat.size > FOCUS_LOCAL_IMAGE_MAX_BYTES) fail(`"${src}" exceeds the ${FOCUS_LOCAL_IMAGE_MAX_BYTES}-byte inline image limit`);
  const realFile = mustRead(() => realpathSync(target), src);
  if (realFile !== realBase && !realFile.startsWith(realBase + sep)) fail(`local image "${src}" escapes the dossier directory`);
  return readFileSync(realFile);
}

function rewriteImages(text: string, realBase: string | undefined): string {
  return text.replace(IMAGE_REF, (whole, alt: string, src: string) => {
    if (!alt.trim()) fail(`alt text is required for image "${src.slice(0, 80)}"`);
    const data = DATA_IMAGE.exec(src);
    if (data) {
      const bytes = Buffer.from(data[2], 'base64');
      if (bytes.toString('base64') !== data[2]) fail(`inline image "${src.slice(0, 80)}…" is not canonical base64`);
      checkBytes(bytes, `image/${data[1]}`, 'inline data image');
      return whole;
    }
    if (src.startsWith('data:')) fail(`only base64 data:image/png|jpeg|gif|webp|svg+xml images are accepted ("${src.slice(0, 80)}")`);
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) fail(`external image "${src.slice(0, 80)}" is refused: images are never fetched`);
    if (src.startsWith('/') || src.startsWith('\\') || /^[a-z]:[\\/]/i.test(src)) fail(`image "${src.slice(0, 80)}" must be a path relative to the dossier file`);
    if (realBase === undefined) return fail(`local image "${src.slice(0, 80)}" needs the dossier directory to resolve its file at build time`);
    const bytes = readLocalImage(src, realBase);
    return `![${alt}](data:${checkBytes(bytes, 'any', src)};base64,${Buffer.from(bytes).toString('base64')})`;
  });
}

/**
 * Return a copy of the dossier document with every markdown image inlined as a `data:` URI.
 * Throws on the first unsafe or unreadable reference; the input is never mutated.
 */
export function inlineLocalImages(document: unknown, baseDir?: string): unknown {
  const realBase = baseDir !== undefined ? realpathSync(baseDir) : undefined;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return value.includes('![') ? rewriteImages(value, realBase) : value;
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return walk(document);
}
