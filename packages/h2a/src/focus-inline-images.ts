/**
 * Build-time inlining of local raster images from dossier `markdown` fields: each distinct
 * file is read once through a confined descriptor, checked by magic bytes and header caps
 * (never extension, never fetched, SVG refused entirely) and replaced with a `data:` URI.
 */
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { INLINE_IMAGE_MAX_BYTES, inlineRasterImageProblem, sniffInlineImageMime } from '@sentropic/focus';

export const FOCUS_LOCAL_IMAGE_MAX_BYTES = INLINE_IMAGE_MAX_BYTES;
const FOCUS_LOCAL_IMAGE_TOTAL_MAX_BYTES = 8 * 1024 * 1024;
const INLINE_IMAGE_MAX_BASE64 = 4 * Math.ceil(INLINE_IMAGE_MAX_BYTES / 3);
const IMAGE_REF = /!\[([^\]\n]*)\]\(([^\s)]+)\)/g;
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/;
const fail = (message: string): never => { throw new Error(`Focus dossier image: ${message}`); };
const confined = (path: string, base: string): boolean => path === base || path.startsWith(base + sep);

interface ImageBudget { total: number; cache: Map<string, Uint8Array> }

const charge = (budget: ImageBudget, key: string, bytes: Uint8Array, source: string): void => {
  if (budget.cache.has(key)) return;
  if (budget.total + bytes.length > FOCUS_LOCAL_IMAGE_TOTAL_MAX_BYTES)
    fail(`cumulative inline images for "${source}" exceed the ${FOCUS_LOCAL_IMAGE_TOTAL_MAX_BYTES}-byte cumulative inline image limit`);
  budget.total += bytes.length;
  budget.cache.set(key, bytes);
};

/** Lexical confinement before any access, then one O_NOFOLLOW descriptor verified and read to a hard bound. */
function readLocalImage(src: string, realBase: string, budget: ImageBudget): Uint8Array {
  let rel = src;
  try { rel = decodeURIComponent(src); } catch { /* Keep the raw reference. */ }
  const target = resolve(realBase, rel);
  if (rel.includes('\0') || !confined(target, realBase)) fail(`local image "${src}" escapes the dossier directory`);
  const cached = budget.cache.get(target);
  if (cached) return cached;
  let fd: number;
  try { fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as { code?: string }).code === 'ELOOP') fail(`local image "${src}" escapes the dossier directory`);
    return fail(`local image "${src}" cannot be read next to the dossier`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) fail(`local image "${src}" is not a regular file`);
    let realFile = '';
    try { realFile = realpathSync(`/proc/self/fd/${fd}`); }
    catch {
      try {
        const candidate = realpathSync(target);
        if (statSync(candidate).dev === stat.dev && statSync(candidate).ino === stat.ino) realFile = candidate;
      } catch { /* Unverifiable confinement fails closed below. */ }
    }
    if (!confined(realFile, realBase)) fail(`local image "${src}" escapes the dossier directory`);
    const chunks: Buffer[] = [], chunk = Buffer.alloc(64 * 1024);
    let total = 0;
    while (total <= INLINE_IMAGE_MAX_BYTES) {
      const read = readSync(fd, chunk, 0, chunk.length, total);
      if (read === 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, read)));
      total += read;
    }
    const bytes = Buffer.concat(chunks, total);
    const problem = inlineRasterImageProblem(bytes, 'any', src);
    if (problem) fail(problem);
    charge(budget, target, bytes, src);
    return bytes;
  } finally { closeSync(fd); }
}

function rewriteImages(text: string, realBase: string | undefined, budget: ImageBudget): string {
  return text.replace(IMAGE_REF, (whole, alt: string, src: string) => {
    if (!alt.trim()) fail(`alt text is required for image "${src.slice(0, 80)}"`);
    if (/^data:image\/svg/i.test(src)) fail(`SVG images are refused ("${src.slice(0, 80)}"): only PNG, JPEG, GIF or WebP raster images are accepted`);
    const data = DATA_IMAGE.exec(src);
    if (data) {
      const b64 = data[2]!;
      if (b64.length > INLINE_IMAGE_MAX_BASE64) fail(`"inline data image" exceeds the ${INLINE_IMAGE_MAX_BYTES}-byte inline image limit`);
      let bytes = budget.cache.get(b64);
      if (!bytes) {
        bytes = Buffer.from(b64, 'base64');
        if ((bytes as Buffer).toString('base64') !== b64) fail(`inline image "${src.slice(0, 80)}…" is not canonical base64`);
        const problem = inlineRasterImageProblem(bytes, `image/${data[1]!}`, 'inline data image');
        if (problem) fail(problem);
        charge(budget, b64, bytes, 'inline data image');
      }
      return whole;
    }
    if (src.startsWith('data:')) fail(`only base64 data:image/png|jpeg|gif|webp raster images are accepted ("${src.slice(0, 80)}"), SVG images are refused`);
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) fail(`external image "${src.slice(0, 80)}" is refused: images are never fetched`);
    if (src.startsWith('/') || src.startsWith('\\') || /^[a-z]:[\\/]/i.test(src)) fail(`image "${src.slice(0, 80)}" must be a path relative to the dossier file`);
    if (realBase === undefined) fail(`local image "${src.slice(0, 80)}" needs the dossier directory to resolve its file at build time`);
    const bytes = readLocalImage(src, realBase!, budget);
    return `![${alt}](data:${sniffInlineImageMime(bytes)!};base64,${Buffer.from(bytes).toString('base64')})`;
  });
}

/**
 * Return a copy of the dossier document with every markdown-field image inlined as a
 * `data:` URI. Only `markdown` string fields are transformed; throws on the first unsafe
 * or unreadable reference; the input is never mutated.
 */
export function inlineLocalImages(document: unknown, baseDir?: string): unknown {
  const realBase = baseDir !== undefined ? realpathSync(baseDir) : undefined;
  const budget: ImageBudget = { total: 0, cache: new Map() };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
        [key, key === 'markdown' && typeof entry === 'string' && entry.includes('![')
          ? rewriteImages(entry, realBase, budget)
          : walk(entry)]));
    return value;
  };
  return walk(document);
}
