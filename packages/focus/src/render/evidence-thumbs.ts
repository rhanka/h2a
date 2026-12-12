import { bibliography } from './evidence.js';
import { verifiedImage } from './evidence-figures.js';
import { isReportDocument } from '../model.js';
import type { FocusDocument } from '../model.js';

export interface Thumbnail { readonly sourceId: string; readonly src: string; readonly alt: string; readonly caption: string; readonly width: number; readonly height: number }
const LIMITS = { bytes: 64 * 1024, axis: 4096, pixels: 4_000_000, count: 32, total: 2 * 1024 * 1024 };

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
      const source = doc.sources.find(s => s.id === id);
      if (!source || count >= LIMITS.count || total + source.size > LIMITS.total) continue;
      const image = verifiedImage(source, LIMITS);
      if (!image) continue;
      const entry = entries.find(e => e.source.id === id && group.citationRefs.includes(e.citation.id)) ?? entries.find(e => e.source.id === id);
      count++; total += source.size;
      list.push({ sourceId: id, src: image.src, width: image.width, height: image.height,
        alt: source.alt || (entry?.citation.label ?? source.title) || id,
        caption: entry ? `[${entry.number}] ${entry.citation.label}` : source.title });
    }
    if (list.length) out.set(group.id, list);
  }
  return out;
}
