import { bibliography } from './evidence.js';
import { decodeEvidence, sha256 } from '../validation/evidence-bytes.js';
import { imageDimensions } from '../validation/evidence-shape.js';
import { isReportDocument } from '../model.js';
import type { FocusDocument } from '../model.js';

export interface Thumbnail { readonly sourceId: string; readonly src: string; readonly alt: string; readonly caption: string; readonly width: number; readonly height: number }
const LIMITS = { bytes: 64 * 1024, axis: 4096, pixels: 4_000_000, count: 32, total: 2 * 1024 * 1024 };
const MEDIA: Record<string, string> = { 'image/png': 'image/png', 'image/jpeg': 'image/jpeg' };

/**
 * Report-mode thumbnails per evidence group (R2/R3): only embedded PNG/JPEG whose SHA-256, signature and
 * byte-derived dimensions verify; anything else, or over budget, stays a textual citation. No validation path.
 */
export function evidenceThumbnails(doc: FocusDocument): ReadonlyMap<string, readonly Thumbnail[]> {
  const out = new Map<string, Thumbnail[]>();
  if (!isReportDocument(doc)) return out;
  const entries = bibliography(doc);
  let count = 0, total = 0;
  for (const group of doc.evidenceGroups) {
    const ids = [...new Set([...group.sourceRefs, ...group.citationRefs.map(id => doc.citations.find(c => c.id === id)?.sourceId ?? '')])];
    const list: Thumbnail[] = [];
    for (const id of ids) {
      const source = doc.sources.find(s => s.id === id), media = source && MEDIA[source.mediaType];
      if (!source || !media || source.encoding !== 'base64' || count >= LIMITS.count) continue;
      try {
        const bytes = decodeEvidence(source.data), size = bytes.length, dims = imageDimensions(bytes, media);
        if (!dims || size > LIMITS.bytes || size !== source.size || total + size > LIMITS.total || sha256(bytes) !== source.sha256) continue;
        const [width, height] = dims;
        if (!width || !height || width > LIMITS.axis || height > LIMITS.axis || width * height > LIMITS.pixels) continue;
        const entry = entries.find(e => e.source.id === id && group.citationRefs.includes(e.citation.id)) ?? entries.find(e => e.source.id === id);
        count++; total += size;
        list.push({ sourceId: id, src: `data:${media};base64,${source.data}`, width, height,
          alt: (source as { alt?: string }).alt || (entry?.citation.label ?? source.title) || id,
          caption: entry ? `[${entry.number}] ${entry.citation.label}` : source.title });
      } catch { /* Invalid carrier: textual fallback. */ }
    }
    if (list.length) out.set(group.id, list);
  }
  return out;
}
