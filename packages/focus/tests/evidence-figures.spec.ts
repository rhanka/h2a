import { describe, expect, it } from 'vitest';
import { crc32, deflateSync } from 'node:zlib';
import { evidenceDiagramFixture as evidenceFixture } from '../../h2a/focus-kit/test/diagram-fixtures.mjs';
import { source } from '../../h2a/focus-kit/test/evidence-fixtures.mjs';
import { sectionFigures } from '../src/render/evidence-figures.js';

const chunk = (type: string, data: Buffer) => {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
};
const png = (w = 8, h = 6, pad = 0, depth = 1) => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth;
  const idat = Buffer.concat([deflateSync(Buffer.alloc((Math.ceil(w / 8) + 1) * h)), Buffer.alloc(pad)]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
};
const pngTruncated = (w = 8, h = 6) => {
  const b = Buffer.alloc(33); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b;
};
const jpeg = () => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 3, 1, 1, 0x11, 0, 0xff, 0xd9]);
const img = (id: string, bytes: Buffer, extra = {}) =>
  ({ ...source(id, bytes, 'image/png'), width: 8, height: 6, alt: `Alt ${id}`, ...extra });
const docWith = (sources: any[], citationRefs: string[], locator: any = { kind: 'image', caption: 'État observé' }) => {
  const doc: any = evidenceFixture();
  doc.sources = sources;
  doc.citations = sources.map((s, i) => ({ id: `c${i}`, sourceId: s.id, label: `Pièce ${i}`, locator }));
  doc.evidenceGroups = [];
  doc.annexes = [];
  for (const section of doc.sections) delete section.citationRefs;
  doc.sections.find((s: any) => s.kind === 'diagram').citationRefs = citationRefs;
  return doc;
};
const diagram = (doc: any) => doc.sections.find((s: any) => s.kind === 'diagram');

describe('diagram section figures', () => {
  it('renders a cited small PNG above its scene data with alt, dimensions and numbered caption', () => {
    const doc = docWith([img('shot', png())], ['c0']);
    const [f] = sectionFigures(doc, diagram(doc));
    expect(f).toMatchObject({ sourceId: 'shot', alt: 'Alt shot', width: 8, height: 6, number: 1 });
    expect(f.src).toBe(`data:image/png;base64,${png().toString('base64')}`);
    expect(f.caption).toBe('[1] État observé');
    expect(f.anchorId).toMatch(/^src-/);
  });
  it('renders nothing for a non-diagram section or a lines locator', () => {
    const doc = docWith([img('shot', png())], ['c0']);
    expect(sectionFigures(doc, doc.sections.find((s: any) => s.kind === 'prose'))).toEqual([]);
    const lines = docWith([img('shot', png())], ['c0'], { kind: 'lines', start: 1, end: 2 });
    expect(sectionFigures(lines, diagram(lines))).toEqual([]);
  });
  it('skips sources whose digest, carrier or media type does not verify', () => {
    const bad = img('bad', png(), { sha256: '0'.repeat(64) });
    const text = { ...source('txt', 'hello'), alt: 'x' };
    const doc = docWith([bad, text], ['c0', 'c1']);
    expect(sectionFigures(doc, diagram(doc))).toEqual([]);
  });
  it('rejects a truncated PNG and an illegal IHDR bit depth', () => {
    const doc = docWith([img('cut', pngTruncated()), img('deep', png(8, 6, 0, 3))], ['c0', 'c1']);
    expect(sectionFigures(doc, diagram(doc))).toEqual([]);
  });
  it('accepts JPEG only under the exact image/jpeg media type, never inherited property names', () => {
    const jpg = (id: string, mediaType: string) => ({ ...source(id, jpeg(), mediaType), width: 3, height: 2, alt: `Alt ${id}` });
    const ok = docWith([jpg('ok', 'image/jpeg')], ['c0']);
    expect(sectionFigures(ok, diagram(ok))).toMatchObject([{ sourceId: 'ok', width: 3, height: 2 }]);
    const doc = docWith([jpg('ctor', 'constructor'), jpg('proto', '__proto__')], ['c0', 'c1']);
    expect(sectionFigures(doc, diagram(doc))).toEqual([]);
  });
  it('shows a repeated citation once per section', () => {
    const doc = docWith([img('shot', png())], ['c0', 'c0']);
    expect(sectionFigures(doc, diagram(doc))).toHaveLength(1);
  });
  it('caps axis at 8192 px and area at 24 M pixels', () => {
    const wide = img('wide', png(8193, 6), { width: 8193 });
    const mega = img('mega', png(5000, 5000), { width: 5000, height: 5000 });
    const doc = docWith([wide, mega], ['c0', 'c1']);
    expect(sectionFigures(doc, diagram(doc))).toEqual([]);
  });
  it('caps figures at 64 per document', () => {
    const sources = Array.from({ length: 65 }, (_, i) => img(`s${i}`, png()));
    const doc = docWith(sources, sources.map((_, i) => `c${i}`));
    expect(sectionFigures(doc, diagram(doc))).toHaveLength(64);
  });
});
