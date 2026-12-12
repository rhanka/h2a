import { expect, it } from 'vitest';
import { E, setup, units, document, freeze, apply } from './editing-fixture.js';
/** The fixture's sections are addressed by `kind`, never by index: a decision dossier may carry a
 * `diagram` section anywhere before its first question, and a diagram holds no editable field. */
const questionOf = (doc: any): any => doc.sections.find((s: any) => s.kind === 'question');
it('should seed distinct stable identities for duplicate source text and bind the exact source, never presentation', () => {
  const { doc, manifest } = setup(); expect(E.seedManifest(doc)).toEqual(manifest);
  const ps = units(doc, manifest); expect(ps[0].text).toBe(ps[1].text); expect(ps[0].paragraphId).not.toBe(ps[1].paragraphId);
  expect(ps.find((p: any) => p.field === 'recommendedAnswer').text).toBe('Raison exacte');
  expect(E.validateManifest(manifest, doc).ok).toBe(true);
  expect(E.validateManifest({ ...manifest, manifestId: 'other' }, doc).ok).toBe(false);
});
it('should segment plain narrative fields into one unit per paragraph with exact offsets', () => {
  expect(E.segmentText('')).toEqual([]);
  expect(E.segmentText('Premier paragraphe\n\nSecond paragraphe').map((s: any) => [s.start, s.end, s.text])).toEqual([[0, 18, 'Premier paragraphe'], [20, 37, 'Second paragraphe']]);
  expect(E.segmentText('A\r\n\r\nB').map((s: any) => [s.start, s.end])).toEqual([[0, 1], [5, 6]]);
  expect(E.segmentText('ligne une\nligne deux\n\nsuite').map((s: any) => s.text)).toEqual(['ligne une\nligne deux', 'suite']);
  expect(E.segmentText('\n\n  \n').map((s: any) => s.text)).toEqual([]);
  const doc = document() as any;
  questionOf(doc).context = 'Premier paragraphe\n\nSecond paragraphe';
  const manifest = E.seedManifest(doc);
  const ps = E.readParagraphs(doc, manifest).filter((p: any) => p.field === 'context');
  expect(ps.map((p: any) => p.text)).toEqual(['Premier paragraphe', 'Second paragraphe']);
  expect(ps[0].paragraphId).not.toBe(ps[1].paragraphId);
  expect(E.validateManifest(manifest, doc).ok).toBe(true);
  const draft = structuredClone(E.readParagraphs(doc, manifest));
  const second = draft.find((p: any) => p.field === 'context' && p.text === 'Second paragraphe');
  draft.find((p: any) => p.paragraphId === second.paragraphId).text = 'Second corrigé';
  const tx = E.diffParagraphs(E.readParagraphs(doc, manifest), draft, 'tx');
  expect(tx.changes).toHaveLength(1);
  expect(tx.changes[0]).toMatchObject({ operation: 'replace', paragraphId: second.paragraphId, before: 'Second paragraphe', after: 'Second corrigé' });
  const moved = E.applyParagraphChanges(doc, manifest, [tx]);
  expect(questionOf(moved.document).context).toBe('Premier paragraphe\n\nSecond corrigé');
  expect(E.validateManifest(moved.manifest, moved.document).ok).toBe(true);
});
it('should reconcile independent corrections of two plain paragraphs without a joint conflict', () => {
  const doc = document() as any;
  questionOf(doc).context = 'Premier paragraphe\n\nSecond paragraphe';
  const manifest = E.seedManifest(doc);
  const base = E.readParagraphs(doc, manifest);
  const second = base.find((p: any) => p.field === 'context' && p.text === 'Second paragraphe');
  const draft = structuredClone(base);
  draft.find((p: any) => p.paragraphId === second.paragraphId).text = 'Second corrigé';
  const value = freeze(doc, manifest, [E.diffParagraphs(base, draft, 'tx')]);
  const third = structuredClone(base);
  third.find((p: any) => p.field === 'context' && p.text === 'Premier paragraphe').text = 'Premier tiers';
  const diverged = E.applyParagraphChanges(doc, manifest, [E.diffParagraphs(base, third, 'tiers')]);
  const out = apply(doc, manifest, value, diverged);
  expect(out.ok, JSON.stringify(out.conflicts)).toBe(true);
  expect(E.readParagraphs(out.document, out.manifest).find((p: any) => p.paragraphId === second.paragraphId).text).toBe('Second corrigé');
});
it('should empty a plain narrative paragraph while keeping its identity', () => {
  const { doc, manifest } = setup(), base = units(doc, manifest);
  const target = base.find((p: any) => p.field === 'recommendedAnswer');
  const draft = structuredClone(base);
  draft.find((p: any) => p.paragraphId === target.paragraphId).text = '';
  const moved = E.applyParagraphChanges(doc, manifest, [E.diffParagraphs(base, draft, 'tx')]);
  expect(E.validateManifest(moved.manifest, moved.document).ok).toBe(true);
  expect(E.readParagraphs(moved.document, moved.manifest).find((p: any) => p.paragraphId === target.paragraphId).text).toBe('');
});
it('should represent a trailing empty paragraph in text/plain after Enter at end of field', () => {
  const doc = document() as any;
  questionOf(doc).context = 'A';
  const manifest = E.seedManifest(doc);
  const all = E.readParagraphs(doc, manifest);
  const at = all.findIndex((p: any) => p.field === 'context');
  const draft = [...all.slice(0, at + 1), { ...all[at], paragraphId: 'fresh:enter', text: '' }, ...all.slice(at + 1)];
  const tx = E.diffParagraphs(all, draft, 'tx');
  expect(tx.changes).toEqual([expect.objectContaining({ operation: 'insert', paragraphId: 'fresh:enter', before: null, after: '' })]);
  const moved = E.applyParagraphChanges(doc, manifest, [tx]);
  expect(questionOf(moved.document).context).toBe('A\n\n');
  expect(E.validateManifest(moved.manifest, moved.document).ok).toBe(true);
  const values = E.readParagraphs(moved.document, moved.manifest).filter((p: any) => p.field === 'context');
  expect(values.map((p: any) => [p.paragraphId, p.text])).toEqual([[all[at].paragraphId, 'A'], ['fresh:enter', '']]);
  expect(E.diffParagraphs(E.readParagraphs(moved.document, moved.manifest), E.readParagraphs(moved.document, moved.manifest), 'noop').changes).toEqual([]);
  const out = apply(doc, manifest, freeze(doc, manifest, [tx]));
  expect(out.ok, JSON.stringify(out.conflicts)).toBe(true);
  expect(E.readParagraphs(out.document, out.manifest).filter((p: any) => p.field === 'context').map((p: any) => p.text)).toEqual(['A', '']);
});
it('should represent fully emptied text/plain paragraphs without losing identities', () => {
  const doc = document() as any;
  questionOf(doc).context = 'A\n\nB';
  const manifest = E.seedManifest(doc);
  const all = E.readParagraphs(doc, manifest);
  const base = all.filter((p: any) => p.field === 'context');
  expect(base.map((p: any) => p.text)).toEqual(['A', 'B']);
  const draft = structuredClone(all);
  for (const p of draft.filter((p: any) => p.field === 'context')) p.text = '';
  const tx = E.diffParagraphs(all, draft, 'tx');
  expect(tx.changes).toEqual([expect.objectContaining({ operation: 'replace', after: '' }), expect.objectContaining({ operation: 'replace', after: '' })]);
  const moved = E.applyParagraphChanges(doc, manifest, [tx]);
  expect(questionOf(moved.document).context).toBe('\n\n');
  expect(E.validateManifest(moved.manifest, moved.document).ok).toBe(true);
  const values = E.readParagraphs(moved.document, moved.manifest).filter((p: any) => p.field === 'context');
  expect(values.map((p: any) => p.text)).toEqual(['', '']);
  expect(values.map((p: any) => p.paragraphId)).toEqual(base.map((p: any) => p.paragraphId));
  const out = apply(doc, manifest, freeze(doc, manifest, [tx]));
  expect(out.ok, JSON.stringify(out.conflicts)).toBe(true);
  expect(E.readParagraphs(out.document, out.manifest).filter((p: any) => p.field === 'context').map((p: any) => [p.paragraphId, p.text])).toEqual(values.map((p: any) => [p.paragraphId, p.text]));
});
it('should keep a trailing soft break inside text/plain (case 3: A\\nB + Enter -> [A\\n, B])', () => {
  const doc = document() as any;
  questionOf(doc).context = 'A\nB';
  const manifest = E.seedManifest(doc);
  const all = E.readParagraphs(doc, manifest);
  const base = all.filter((p: any) => p.field === 'context');
  expect(base.map((p: any) => p.text)).toEqual(['A\nB']);
  const draft = structuredClone(all);
  const at = draft.findIndex((p: any) => p.field === 'context');
  draft[at].text = 'A\n';
  draft.splice(at + 1, 0, { ...draft[at], paragraphId: 'fresh:trailing', text: 'B' });
  const tx = E.diffParagraphs(all, draft, 'tx');
  const moved = E.applyParagraphChanges(doc, manifest, [tx]);
  expect(questionOf(moved.document).context).toBe('A\n\n\nB');
  expect(E.validateManifest(moved.manifest, moved.document).ok).toBe(true);
  const values = E.readParagraphs(moved.document, moved.manifest).filter((p: any) => p.field === 'context');
  expect(values.map((p: any) => p.text)).toEqual(['A\n', 'B']);
  expect(E.diffParagraphs(E.readParagraphs(moved.document, moved.manifest), E.readParagraphs(moved.document, moved.manifest), 'noop').changes).toEqual([]);
  const out = apply(doc, manifest, freeze(doc, manifest, [tx]));
  expect(out.ok, JSON.stringify(out.conflicts)).toBe(true);
  expect(E.readParagraphs(out.document, out.manifest).filter((p: any) => p.field === 'context').map((p: any) => p.text)).toEqual(['A\n', 'B']);
});
it('should keep a leading soft break inside text/plain (case 3 mirror: A\\nB + Enter -> [A, \\nB])', () => {
  const doc = document() as any;
  questionOf(doc).context = 'A\nB';
  const manifest = E.seedManifest(doc);
  const all = E.readParagraphs(doc, manifest);
  const draft = structuredClone(all);
  const at = draft.findIndex((p: any) => p.field === 'context');
  draft[at].text = 'A';
  draft.splice(at + 1, 0, { ...draft[at], paragraphId: 'fresh:leading', text: '\nB' });
  const tx = E.diffParagraphs(all, draft, 'tx');
  const moved = E.applyParagraphChanges(doc, manifest, [tx]);
  expect(questionOf(moved.document).context).toBe('A\n\n\nB');
  expect(E.validateManifest(moved.manifest, moved.document).ok).toBe(true);
  const values = E.readParagraphs(moved.document, moved.manifest).filter((p: any) => p.field === 'context');
  expect(values.map((p: any) => p.text)).toEqual(['A', '\nB']);
  expect(E.diffParagraphs(E.readParagraphs(moved.document, moved.manifest), E.readParagraphs(moved.document, moved.manifest), 'noop').changes).toEqual([]);
  const out = apply(doc, manifest, freeze(doc, manifest, [tx]));
  expect(out.ok, JSON.stringify(out.conflicts)).toBe(true);
  expect(E.readParagraphs(out.document, out.manifest).filter((p: any) => p.field === 'context').map((p: any) => p.text)).toEqual(['A', '\nB']);
});
it('should refuse a plain paragraph value spanning several blocks', () => {
  const doc = document() as any;
  questionOf(doc).context = 'Premier paragraphe\n\nSecond paragraphe';
  const manifest = E.seedManifest(doc);
  const base = E.readParagraphs(doc, manifest);
  const draft = structuredClone(base);
  draft.find((p: any) => p.field === 'context').text = 'Bloc unique\n\nsur deux blocs';
  expect(() => E.diffParagraphs(base, draft, 'tx')).not.toThrow();
  expect(() => E.applyParagraphChanges(doc, manifest, [E.diffParagraphs(base, draft, 'tx')])).toThrow('unsupported-paragraph-format');
});
it('should refuse an internal fragment carried as a paragraph (ABC -> [1,2))', () => {
  const doc = document() as any;
  questionOf(doc).context = 'ABC';
  const manifest = E.seedManifest(doc);
  const mapping = structuredClone(manifest.paragraphs).map((p: any) => p.field === 'context'
    ? { ...p, range: { ...p.range, start: 1, end: 2 } } : p);
  expect(() => E.carryManifest(doc, manifest, mapping)).toThrow(/unsupported-range/);
});
it('should refuse a recomputed manifest over an internal fragment (ABCDE -> [1,4])', () => {
  const doc = document() as any;
  questionOf(doc).context = 'ABCDE';
  const manifest = E.seedManifest(doc);
  const paragraphs = structuredClone(manifest.paragraphs).map((p: any) => p.field === 'context'
    ? { ...p, range: { ...p.range, start: 1, end: 4 } } : p);
  const recalculated = E.sealManifest({ schemaVersion: 1, manifestId: manifest.manifestId, documentRef: doc.ref,
    baseHash: manifest.baseHash, fields: structuredClone(manifest.fields), paragraphs, retiredParagraphIds: [] });
  expect(E.validateManifest(recalculated, doc).ok).toBe(false);
  expect(() => E.readParagraphs(doc, recalculated)).toThrow(/unsupported-range/);
});
it('should preserve explicit identities across an agent revision with an insertion before the second paragraph', () => {
  const { doc, manifest } = setup(), old = units(doc, manifest), next = structuredClone(doc) as any;
  next.sections[0].markdown = 'Nouveau\n\n' + next.sections[0].markdown;
  const mapping = manifest.paragraphs.map((p: any) => p.nodeId === 'p/~' ? { ...p, range: { ...p.range, start: p.range.start + 9, end: p.range.end + 9 }, order: p.order + 1 } : p);
  mapping.push({ ...manifest.paragraphs[0], paragraphId: 'fresh:insert', range: { start: 0, end: 7, unit: 'utf16' }, order: 0 });
  const carried = E.carryManifest(next, manifest, mapping);
  expect(units(next, carried).find((p: any) => p.paragraphId === old[1].paragraphId).text).toBe(old[1].text);
});
