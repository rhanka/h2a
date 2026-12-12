import { bibliography } from './evidence.js';
import { decodeEvidence, sha256 } from '../validation/evidence-bytes.js';
import { imageDimensions } from '../validation/evidence-shape.js';
import { isEvidenceDossier } from '../model.js';
import type { EvidenceSource, FocusDocument, FocusNode } from '../model.js';

export interface VerifiedImage { readonly src: string; readonly width: number; readonly height: number }
export interface ImageLimits { readonly bytes: number; readonly axis: number; readonly pixels: number }
export interface EvidenceFigure extends VerifiedImage {
  readonly sourceId: string; readonly alt: string; readonly caption: string;
  readonly number: number; readonly anchorId: string;
}
/** Inline diagram figures: larger than thumbnails, still bounded per image and per document. */
export const FIGURE_LIMITS: ImageLimits & { readonly count: number } =
  { bytes: 2 * 1024 * 1024, axis: 8192, pixels: 24_000_000, count: 64 };
const PNG_DEPTHS: Record<number, readonly number[]> =
  { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
/** Structural decodability beyond the header dims: PNG chunks fit the buffer, IHDR depth/colour is
 * legal, an IDAT exists and a final IEND closes the file; JPEG ends with EOI (its SOF dims already
 * came from imageDimensions). A header-only or truncated carrier is never inserted into the DOM. */
function decodableImage(bytes: Uint8Array, media: 'image/png' | 'image/jpeg'): boolean {
  if (media === 'image/jpeg')
    return bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216
      && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
  if (bytes.length < 45 || ![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8, idat = false;
  while (off + 8 <= bytes.length) {
    const len = view.getUint32(off), type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (off + 12 + len > bytes.length) return false;
    if (off === 8 && (type !== 'IHDR' || len !== 13 || !PNG_DEPTHS[bytes[off + 17]]?.includes(bytes[off + 16]))) return false;
    if (type === 'IDAT') idat = true;
    if (type === 'IEND') return len === 0 && idat && off + 12 === bytes.length;
    off += 12 + len;
  }
  return false;
}

/**
 * The one image check shared by thumbnails and diagram figures: embedded PNG/JPEG whose carrier,
 * byte size, SHA-256 and byte-derived dimensions verify (and match any declared dimensions).
 * Anything else returns undefined so the caller keeps the textual citation. No validation path.
 */
export function verifiedImage(source: EvidenceSource, limits: ImageLimits): VerifiedImage | undefined {
  const media = source.mediaType === 'image/png' ? 'image/png'
    : source.mediaType === 'image/jpeg' ? 'image/jpeg' : undefined;
  if (!media || source.encoding !== 'base64') return undefined;
  try {
    const bytes = decodeEvidence(source.data);
    if (bytes.length > limits.bytes || bytes.length !== source.size || sha256(bytes) !== source.sha256) return undefined;
    const dims = imageDimensions(bytes, media);
    if (!dims || !decodableImage(bytes, media)) return undefined;
    const [width, height] = dims;
    if (!width || !height || width > limits.axis || height > limits.axis || width * height > limits.pixels) return undefined;
    if ((source.width !== undefined && source.width !== width) || (source.height !== undefined && source.height !== height)) return undefined;
    return { src: `data:${media};base64,${source.data}`, width, height };
  } catch { return undefined; }
}

/**
 * Diagram figures by section id: every citation with an `image` locator in a `diagram` section,
 * in citationRefs order, once per source, up to the per-document cap. Derived at render time only;
 * no byte is added to the canonical document.
 */
export function diagramFigures(doc: FocusDocument): ReadonlyMap<string, readonly EvidenceFigure[]> {
  const out = new Map<string, EvidenceFigure[]>();
  if (!isEvidenceDossier(doc)) return out;
  const byCitation = new Map(bibliography(doc).map(entry => [entry.citation.id, entry] as const));
  let count = 0;
  for (const section of doc.sections) {
    if (section.kind !== 'diagram') continue;
    const seen = new Set<string>(), list: EvidenceFigure[] = [];
    for (const ref of section.citationRefs ?? []) {
      if (count >= FIGURE_LIMITS.count) break;
      const entry = byCitation.get(ref);
      if (!entry || entry.citation.locator.kind !== 'image' || seen.has(entry.source.id)) continue;
      const image = verifiedImage(entry.source, FIGURE_LIMITS);
      if (!image) continue;
      seen.add(entry.source.id); count++;
      list.push({ ...image, sourceId: entry.source.id, number: entry.number, anchorId: entry.anchorId,
        alt: entry.source.alt || entry.citation.label || entry.source.title,
        caption: `[${entry.number}] ${entry.citation.locator.caption}` });
    }
    if (list.length) out.set(section.id, list);
  }
  return out;
}

/** Figures for one section; empty unless it is a diagram citing verified image sources. */
export function sectionFigures(doc: FocusDocument, node: FocusNode): readonly EvidenceFigure[] {
  return node.kind === 'diagram' ? diagramFigures(doc).get(node.id) ?? [] : [];
}
