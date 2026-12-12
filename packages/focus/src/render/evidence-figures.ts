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
const MEDIA: Record<string, string> = { 'image/png': 'image/png', 'image/jpeg': 'image/jpeg' };

/**
 * The one image check shared by thumbnails and diagram figures: embedded PNG/JPEG whose carrier,
 * byte size, SHA-256 and byte-derived dimensions verify (and match any declared dimensions).
 * Anything else returns undefined so the caller keeps the textual citation. No validation path.
 */
export function verifiedImage(source: EvidenceSource, limits: ImageLimits): VerifiedImage | undefined {
  const media = MEDIA[source.mediaType];
  if (!media || source.encoding !== 'base64') return undefined;
  try {
    const bytes = decodeEvidence(source.data);
    if (bytes.length > limits.bytes || bytes.length !== source.size || sha256(bytes) !== source.sha256) return undefined;
    const dims = imageDimensions(bytes, media);
    if (!dims) return undefined;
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
