import { describe, expect, it } from 'vitest';
import { crc32, deflateSync } from 'node:zlib';
import { evidenceFixture, source } from '../../h2a/focus-kit/test/evidence-fixtures.mjs';
import { evidenceThumbnails } from '../src/render/evidence-thumbs.js';

const chunk = (type: string, data: Buffer) => {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
};
const png = (w = 1, h = 1, pad = 0) => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 1;
  const idat = Buffer.concat([deflateSync(Buffer.alloc((Math.ceil(w / 8) + 1) * h)), Buffer.alloc(pad)]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
};
const pngTruncated = (w = 1, h = 1) => {
  const b = Buffer.alloc(33); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b;
};
const jpeg = () => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 3, 1, 1, 0x11, 0, 0xff, 0xd9]);
const img = (id: string, bytes: Buffer, mediaType = 'image/png', extra = {}) => ({ ...source(id, bytes, mediaType), alt: `Alt ${id}`, ...extra });
const report = (sources: any[], groups?: any[]) => {
  const doc: any = evidenceFixture(); doc.kind = 'report';
  doc.sources = sources;
  doc.citations = sources.map((s, i) => ({ id: `c${i}`, sourceId: s.id, label: `Pièce ${i}`, locator: { kind: 'image', caption: 'x' } }));
  doc.evidenceGroups = groups ?? [{ id: 'g', summary: 'Paire', citationRefs: doc.citations.map((c: any) => c.id), sourceRefs: sources.map(s => s.id) }];
  return doc;
};
const flat = (doc: any) => [...evidenceThumbnails(doc).values()].flat();

describe('report evidence thumbnails', () => {
  it('should render 26 valid sources in 13 ordered pairs', () => {
    const sources = Array.from({ length: 26 }, (_, i) => img(`s${i}`, png(2 + i, 2)));
    const groups = Array.from({ length: 13 }, (_, g) => ({ id: `g${g}`, summary: 'p', citationRefs: [`c${2 * g}`, `c${2 * g + 1}`], sourceRefs: [`s${2 * g}`, `s${2 * g + 1}`] }));
    const map = evidenceThumbnails(report(sources, groups));
    expect(flat(report(sources, groups))).toHaveLength(26);
    expect([...map.keys()]).toEqual(groups.map(g => g.id));
    expect(map.get('g3')!.map(t => t.sourceId)).toEqual(['s6', 's7']);
  });
  it('should render a source once per group however many citations repeat it', () => {
    const doc = report([img('a', png())]); doc.citations.push({ ...doc.citations[0], id: 'again' }); doc.evidenceGroups[0].citationRefs.push('again');
    expect(flat(doc)).toHaveLength(1);
  });
  it('should build canonical data URIs for PNG and JPEG', () => {
    const [a, b] = flat(report([img('a', png()), img('b', jpeg(), 'image/jpeg')]));
    expect(a.src).toBe(`data:image/png;base64,${png().toString('base64')}`);
    expect(b.src).toBe(`data:image/jpeg;base64,${jpeg().toString('base64')}`);
  });
  it('should fall back on a truncated PNG and on inherited media property names', () => {
    const inherited = ['constructor', '__proto__'].map((m, i) => img(`i${i}`, jpeg(), m));
    expect(flat(report([img('cut', pngTruncated()), ...inherited]))).toEqual([]);
  });
  it('should fall back on digest, carrier and media-type mismatch', () => {
    const bad = img('d', png(), 'image/png', { sha256: '0'.repeat(64) });
    const garbage = img('m', Buffer.from('not an image at all, long enough to pass')), mime = img('t', jpeg(), 'image/png');
    expect(flat(report([bad, garbage, mime]))).toEqual([]);
  });
  it('should fall back on invalid base64 carrier', () => {
    expect(flat(report([img('b', png(), 'image/png', { data: '!!!not-base64!!!' })]))).toEqual([]);
  });
  it('should cap raster area at 4,000,000 pixels', () => {
    expect(flat(report([img('p', png(2000, 2001))]))).toEqual([]);
    expect(flat(report([img('q', png(2000, 2000))]))).toHaveLength(1);
  });
  it('should number the caption from the report citation when the group cites the source only through sourceRefs', () => {
    const doc = report([img('a', png())]); doc.evidenceGroups = [{ id: 'g', summary: 'x', citationRefs: [], sourceRefs: ['a'] }, { id: 'h', summary: 'y', citationRefs: ['c0'], sourceRefs: [] }];
    expect(evidenceThumbnails(doc).get('g')![0].caption).toMatch(/^\[\d+\] Pièce 0$/);
  });
  it('should ignore SVG, GIF, WebP and non-base64 carriers', () => {
    const others = ['image/svg+xml', 'image/gif', 'image/webp'].map((m, i) => img(`o${i}`, png(), m));
    expect(flat(report([...others, img('r', png(), 'image/png', { encoding: 'utf8' })]))).toEqual([]);
  });
  it('should fall back on byte, dimension and report-budget overflow', () => {
    expect(flat(report([img('big', png(1, 1, 64 * 1024))]))).toEqual([]);
    expect(flat(report([img('wide', png(4097, 1)), img('mega', png(4096, 2000))]))).toEqual([]);
    expect(flat(report(Array.from({ length: 40 }, (_, i) => img(`n${i}`, png(1 + i, 1)))))).toHaveLength(32);
  });
  it('should keep hostile alt and caption as plain strings and fall back on source title', () => {
    const [t] = flat(report([img('x', png(), 'image/png', { alt: '<img src=x onerror=alert(1)>' })]));
    expect(t.alt).toBe('<img src=x onerror=alert(1)>');
    const [u] = flat(report([{ ...img('y', png()), alt: undefined }]));
    expect(u.alt).toBe('Pièce 0');
  });
  it('should render nothing outside report mode', () => {
    const doc = report([img('a', png())]); delete doc.kind;
    expect(evidenceThumbnails(doc).size).toBe(0);
  });
});
