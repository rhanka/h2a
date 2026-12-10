import type { EvidenceSource } from '../model.js';
import type { ValidationIssue } from './index.js';
import { decodeEvidence, evidenceLines, evidenceText, sha256 } from './evidence-bytes.js';
import { array, fail, imageDimensions, MAX_EMBEDDED_BYTES, record, text } from './evidence-shape.js';
export const isTextSource = (media: string): boolean => /^text\/[a-z0-9.+-]+$/.test(media)
  || ['application/json', 'application/yaml', 'application/x-yaml', 'application/x-ndjson'].includes(media);
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const provenance = (o: unknown): boolean => { const f = rec(o) ? (Object.hasOwn(o, 'uri') ? ['uri'] : ['repo', 'revision', 'path']) : undefined;
  return f !== undefined && rec(o) && Object.keys(o).length === f.length && f.every((k) => typeof o[k] === 'string' && (o[k] as string).trim() !== ''); };
/** One decode per source: contractual codes plus the full metadata verdict every consumer reuses. */
export interface ImageVerdict { readonly codes: readonly string[]; readonly bytes: Uint8Array | undefined; readonly dimensions: readonly [number, number] | undefined; readonly metadata: boolean; readonly digest: boolean; readonly valid: boolean }
export function imageVerdict(s: Record<string, unknown>): ImageVerdict {
  const codes: string[] = [], media = s.mediaType;
  let bytes: Uint8Array | undefined;
  if (s.encoding === 'base64' && typeof s.data === 'string' && s.data !== '' && !/^[a-z][a-z0-9+.-]*:/i.test(s.data)) try { bytes = decodeEvidence(s.data); } catch { bytes = undefined; }
  if (!provenance(s.origin)) codes.push('missing_image_provenance');
  if (bytes === undefined) codes.push('missing_or_remote_image_data'); else if (bytes.length > MAX_EMBEDDED_BYTES) codes.push('embedded_image_too_large');
  const dimensions = bytes !== undefined && typeof media === 'string' && RASTER_TYPES.has(media) ? imageDimensions(bytes, media) : undefined;
  if (typeof media !== 'string' || !RASTER_TYPES.has(media) || (bytes !== undefined && bytes.length <= MAX_EMBEDDED_BYTES && dimensions === undefined)) codes.push('unsupported_image_media_type');
  const metadata = dimensions !== undefined && Number.isSafeInteger(s.width) && Number.isSafeInteger(s.height) && dimensions[0] > 0 && dimensions[1] > 0 && dimensions[0] === s.width && dimensions[1] === s.height; const digest = bytes !== undefined && typeof s.sha256 === 'string' && /^[a-f0-9]{64}$/.test(s.sha256) && sha256(bytes) === s.sha256;
  const valid = codes.length === 0 && metadata && digest && bytes !== undefined && s.size === bytes.length && Object.keys(s).every((k) => ['id','title','origin','mediaType','encoding','data','sha256','size','width','height','alt'].includes(k)) && [s.id, s.title, s.alt].every((v) => typeof v === 'string' && v.trim() !== '');
  return { codes, bytes, dimensions, metadata, digest, valid };
}
const MESSAGES: Record<string, string> = { missing_image_provenance: 'carries no origin provenance (uri, or repo + revision + path)', missing_or_remote_image_data: 'carries no embedded base64 bytes; a remote URI is not accepted',
  embedded_image_too_large: 'exceeds the 64 KiB embedded image cap', unsupported_image_media_type: 'is not a supported raster for its declared media type' };
export interface ImageSourcePass { readonly issues: readonly ValidationIssue[]; readonly valid: ReadonlySet<string>; readonly known: ReadonlySet<string>; readonly imageIndexes: ReadonlySet<number>; readonly byIndex: ReadonlyMap<number, ImageVerdict> }
/** The single source-validation pass: image sources are identified by media type, by an image-section reference, or by image metadata, decoded once, and judged once. */
export function checkImageSources(value: unknown): ImageSourcePass {
  const issues: ValidationIssue[] = [], valid = new Set<string>(), known = new Set<string>(), imageIndexes = new Set<number>(), byIndex = new Map<number, ImageVerdict>();
  const root = rec(value) ? value : undefined, sources = root && Array.isArray(root.sources) ? root.sources : [];
  const referenced = new Set<string>();
  if (root && Array.isArray(root.sections)) for (const s of root.sections) if (rec(s) && s.kind === 'image' && typeof s.sourceId === 'string') referenced.add(s.sourceId);
  sources.forEach((raw, i) => {
    if (!rec(raw)) return;
    if (typeof raw.id === 'string') known.add(raw.id);
    if (!((typeof raw.mediaType === 'string' && raw.mediaType.startsWith('image/')) || (typeof raw.id === 'string' && referenced.has(raw.id)) || ['width','height','alt'].some((k) => Object.hasOwn(raw, k)))) return;
    imageIndexes.add(i); const verdict = imageVerdict(raw); byIndex.set(i, verdict);
    if (verdict.valid && typeof raw.id === 'string') valid.add(raw.id);
    for (const code of verdict.codes) issues.push({ path: `$.sources[${i}]`, code, message: `source "${typeof raw.id === 'string' ? raw.id : i}" ${MESSAGES[code]}` });
  });
  return { issues, valid, known, imageIndexes, byIndex };
}
export function checkSources(value: unknown, register: (id: string, path: string) => void, pre?: ReadonlyMap<number, ImageVerdict>): { sources: EvidenceSource[]; lineCounts: Map<string, number> } {
  const lineCounts = new Map<string, number>();
  const sources = array(value, '$.sources').map((raw, i) => {
    const path = `$.sources[${i}]`;
    const s = record(raw, path, ['id','title','origin','mediaType','encoding','data','sha256','size'], ['width','height','alt']);
    for (const key of ['id','title','mediaType','sha256']) text(s[key], `${path}.${key}`);
    register(s.id as string, `${path}.id`);
    const origin = s.origin as Record<string, unknown>;
    const fields = origin && Object.hasOwn(origin, 'uri') ? ['uri'] : ['repo','revision','path'];
    record(origin, `${path}.origin`, fields);
    for (const key of fields) text(origin[key], `${path}.origin.${key}`);
    if (s.encoding !== 'base64') fail(`${path}.encoding`, 'source_encoding', 'Only original base64 bytes are accepted');
    const media = s.mediaType as string;
    if (!isTextSource(media) && !RASTER_TYPES.has(media)) fail(`${path}.mediaType`, 'unsupported_media', `Unsupported media for source ${s.id}`);
    const verdict = pre?.get(i) ?? (isTextSource(media) ? undefined : imageVerdict(s));
    let bytes: Uint8Array;
    try { bytes = verdict !== undefined ? verdict.bytes ?? fail(`${path}.data`, 'source_encoding', `Invalid base64 for source ${s.id}`) : decodeEvidence(text(s.data, `${path}.data`, true)); }
    catch { return fail(`${path}.data`, 'source_encoding', `Invalid base64 for source ${s.id}`); }
    if (!Number.isSafeInteger(s.size) || s.size !== bytes.length) fail(`${path}.size`, 'source_size', `Byte size mismatch for source ${s.id}`);
    if (!(verdict !== undefined ? verdict.digest : /^[a-f0-9]{64}$/.test(s.sha256 as string) && sha256(bytes) === s.sha256)) fail(`${path}.sha256`, 'source_digest', `SHA-256 mismatch for source ${s.id}`);
    if (isTextSource(media)) {
      try { lineCounts.set(s.id as string, evidenceLines(evidenceText(bytes)).length); }
      catch { fail(`${path}.data`, 'source_encoding', `Invalid UTF-8 for source ${s.id}`); }
      for (const key of ['width','height','alt']) if (s[key] !== undefined) fail(`${path}.${key}`, 'invalid_evidence', 'Image metadata on text');
    } else {
      if (bytes.length > MAX_EMBEDDED_BYTES) fail(`${path}.data`, 'embedded_image_too_large', `Embedded image exceeds 64 KiB for source ${s.id}`);
      text(s.alt, `${path}.alt`);
      if (verdict?.dimensions === undefined) fail(`${path}.mediaType`, 'unsupported_image_media_type', `Image signature mismatch for source ${s.id}`);
      if (!verdict?.metadata) fail(path, 'image_metadata', `Image dimensions mismatch for source ${s.id}`);
    }
    return s as unknown as EvidenceSource;
  });
  return { sources, lineCounts };
}
