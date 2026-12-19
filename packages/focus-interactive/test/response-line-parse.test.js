import test from 'node:test';
import assert from 'node:assert/strict';

import { formatAnswerComment, parseResponseLine, responseLine } from '../dist/index.js';

const questions = [{ id: 'one' }, { id: 'two' }, { id: 'three' }];
const sets = questions.map(q => ({
  questionId: q.id,
  options: [{ id: `${q.id}-a`, label: `Option ${q.id} A` }, { id: `${q.id}-b`, label: `Option ${q.id} B` }],
}));

test('parseResponseLine reads back every answer of a full responseLine()', () => {
  const line = responseLine(questions, sets,
    new Map([['one', 'one-a'], ['two', 'two-b']]),
    new Map([['one', 'Je préfère le fichier portable.'], ['three', 'ignored without answer']]));
  assert.equal(line, 'D1 A — Option one A (commentaire : Je préfère le fichier portable.) · D2 B — Option two B · D3 —');
  assert.deepEqual(parseResponseLine(line), [
    { code: 'D1', option: 'A', label: 'Option one A', note: 'Je préfère le fichier portable.' },
    { code: 'D2', option: 'B', label: 'Option two B', note: null },
    { code: 'D3', option: null, label: null, note: null },
  ]);
});

test('parseResponseLine round-trips responseLine() with hostile comments, labels and authored codes', () => {
  const cases = [
    [[{ id: 'one' }], [{ questionId: 'one', options: [{ id: 'one-a' }] }], new Map([['one', 'one-a']]),
      new Map([['one', 'version (beta) · ligne 2']])],
    [[{ id: 'one' }, { id: 'two' }],
      [{ questionId: 'one', options: [{ id: 'one-a', label: 'Fichier (portable) — v2' }] },
        { questionId: 'two', options: [{ id: 'two-a', label: 'Page hébergée' }] }],
      new Map([['one', 'one-a']]), new Map([['one', 'ok) · D2 A — faux\u0000\u202e\nligne']])],
    [[{ id: 'D2' }, { id: 'D11' }], [{ questionId: 'D11', options: Array.from({ length: 28 }, (_, i) => ({ id: `o${i}` })) }],
      new Map([['D11', 'o27']]), new Map()],
  ];
  for (const [qs, os, selections, comments] of cases) {
    const line = responseLine(qs, os, selections, comments);
    const parsed = parseResponseLine(line);
    assert.equal(parsed.length, qs.length, line);
    const rebuilt = parsed.map(a => `${a.code} ${a.option ?? '—'}${a.label ? ` — ${a.label}` : ''}${a.note === null ? '' : formatAnswerComment(a.note)}`)
      .join(' · ');
    assert.equal(rebuilt, line);
  }
  assert.deepEqual(parseResponseLine('D2 — · D11 AB'), [
    { code: 'D2', option: null, label: null, note: null },
    { code: 'D11', option: 'AB', label: null, note: null },
  ]);
});

test('parseResponseLine accepts newline separators, short forms and a case-insensitive code', () => {
  assert.deepEqual(parseResponseLine('d1 A\r\nD2 —\n\nD3 B (commentaire : vite)  '), [
    { code: 'D1', option: 'A', label: null, note: null },
    { code: 'D2', option: null, label: null, note: null },
    { code: 'D3', option: 'B', label: null, note: 'vite' },
  ]);
  assert.deepEqual(parseResponseLine('D1 A · D2 B\nD3 C'),
    ['A', 'B', 'C'].map((option, i) => ({ code: `D${i + 1}`, option, label: null, note: null })));
});

test('parseResponseLine yields no decision for prose or a partly invalid line', () => {
  for (const text of ['', '   ', 'Je prends D1 A, merci', 'D1 A\nmerci', 'D0 A', 'D1', 'D1 a', 'D1 A1',
    'D1  A', 'D1 A · ', 'D1 A —', 'D1 A (commentaire : x', 'OK pour moi']) {
    assert.deepEqual(parseResponseLine(text), [], JSON.stringify(text));
  }
});
