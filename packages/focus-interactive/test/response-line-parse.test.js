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

// Property-style round-trip over enumerated fixtures (no runtime randomness): every
// responseLine() output must read back to exactly the answers it encodes — same codes,
// same options, the visible label and comment text — and never to a fabricated answer.
const CONTROL = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const expectedLabel = label => (label ?? '').replace(CONTROL, ' ').replace(/·/g, '/')
  .replace(/\s+/g, ' ').trim().replace(/\((?=\s*commentaire\s*:)/gi, '[') || null;
const LABELS = [undefined, '', 'Option A', 'trailing ', ' leading', 'voir · D2 B — annexe', '(beta) · D12 ref',
  'a·b', 'x (commentaire : y)', 'X (COMMENTAIRE : y)', 'Fichier (portable) — v2', 'D2 —', '—', '  ',
  'tab\tnew\nline\r\u202e', ' · D1 A', 'fin · D3 —', 'D1 A — x · D2 B (commentaire : z)',
  'a (commentaire  : y)', 'b (commentaire\u00a0: y)', 'c (commentaire\u202f: y)', 'd (commentaire\t: y)',
  'e (commentaire :\ty)', 'f (Commentaire\u00a0:\u00a0y)', 'g (cOmMeNtAiRe :  y)', 'h (commentaire\u2009:\u3000y)'];
const COMMENTS = [undefined, '', 'note', 'ok) · D2 A — faux\u0000\n', '(commentaire : z)', ' · D3 B '];
const SHAPES = [[{ id: 'one' }, { id: 'two' }, { id: 'three' }], [{ id: 'D2' }, { id: 'x' }, { id: 'D11' }]];

test('parseResponseLine round-trips every enumerated responseLine() without fabricating answers', () => {
  let cases = 0;
  for (const qs of SHAPES) {
    const codes = qs.map((_, i) => ({ D2: 'D2', x: 'D1', D11: 'D11' })[qs[i].id] ?? `D${i + 1}`);
    for (let li = 0; li < LABELS.length; li++) for (let ci = 0; ci < COMMENTS.length; ci++) for (let s = 0; s < 27; s++) {
      const picks = qs.map((_, k) => Math.floor(s / 3 ** k) % 3 - 1);
      const os = qs.map((q, k) => ({ questionId: q.id,
        options: [0, 1].map(o => ({ id: `${q.id}-${o}`, label: LABELS[(li + 2 * k + o) % LABELS.length] })) }));
      const selections = new Map(qs.flatMap((q, k) => picks[k] < 0 ? [] : [[q.id, `${q.id}-${picks[k]}`]]));
      const comments = new Map(qs.flatMap((q, k) => COMMENTS[(ci + k) % COMMENTS.length] === undefined ? []
        : [[q.id, COMMENTS[(ci + k) % COMMENTS.length]]]));
      const line = responseLine(qs, os, selections, comments);
      const expected = qs.map((q, k) => {
        const answered = picks[k] >= 0;
        const note = answered ? formatAnswerComment(comments.get(q.id)).slice(' (commentaire : '.length, -1) || null : null;
        return { code: codes[k], option: answered ? 'AB'[picks[k]] : null,
          label: answered ? expectedLabel(os[k].options[picks[k]].label) : null, note };
      });
      assert.deepEqual(parseResponseLine(line), expected, JSON.stringify(line));
      cases++;
    }
  }
  assert.equal(cases, SHAPES.length * LABELS.length * COMMENTS.length * 27);
});

test('an option label carrying " · D2 B — " never injects a phantom answer nor moves the comment', () => {
  const line = responseLine([{ id: 'one' }, { id: 'two' }],
    [{ questionId: 'one', options: [{ id: 'one-a', label: 'voir · D2 B — annexe' }] },
      { questionId: 'two', options: [{ id: 'two-a', label: 'A' }, { id: 'two-b', label: 'B' }] }],
    new Map([['one', 'one-a']]), new Map([['one', 'note confidentielle']]));
  assert.deepEqual(parseResponseLine(line), [
    { code: 'D1', option: 'A', label: 'voir / D2 B — annexe', note: 'note confidentielle' },
    { code: 'D2', option: null, label: null, note: null },
  ]);
});

test('an option label whose "(commentaire :" uses odd spacing or case never forges a note', () => {
  for (const [label, shown] of [
    ['Préférer (commentaire\u00a0: voir annexe)', 'Préférer [commentaire : voir annexe)'],
    ['Option (commentaire  :  note)', 'Option [commentaire : note)'],
    ['Option (COMMENTAIRE\u202f:\tnote)', 'Option [COMMENTAIRE : note)'],
    ['Option ( commentaire\t:note)', 'Option [ commentaire :note)'],
  ]) {
    const line = responseLine([{ id: 'one' }], [{ questionId: 'one', options: [{ id: 'one-a', label }] }],
      new Map([['one', 'one-a']]), new Map());
    assert.deepEqual(parseResponseLine(line), [{ code: 'D1', option: 'A', label: shown, note: null }], JSON.stringify(line));
  }
});

// F-4: every Focus dossier and the Track owner table ask for the copyable line
// « Réponse : D1 A · D2 B »; the « Réponse : » label is optional and read once, first.
test('the dossier answer line « Réponse : D1 A · D2 B » reads back, its label optional', () => {
  const both = [{ code: 'D1', option: 'A', label: null, note: null }, { code: 'D2', option: 'B', label: null, note: null }];
  for (const text of ['Réponse : D1 A · D2 B', 'D1 A · D2 B', '  Réponse : D1 A · D2 B  ', 'Réponse\u00a0: D1 A · D2 B',
    'Réponse\u202f:\u00a0D1 A · D2 B', 'réponse : D1 A · D2 B', 'Reponse: D1 A · D2 B', 'Réponse :\nD1 A\nD2 B']) {
    assert.deepEqual(parseResponseLine(text), both, JSON.stringify(text));
  }
  const line = responseLine(questions, sets, new Map([['one', 'one-a']]), new Map([['one', 'Réponse : D2 B']]));
  assert.deepEqual(parseResponseLine(`Réponse : ${line}`), parseResponseLine(line));
  assert.equal(parseResponseLine(line).length, 3);
});

test('the « Réponse : » label never makes prose, a repeated or misplaced label an answer', () => {
  for (const text of ['Réponse :', 'Réponse : ', 'Réponse : merci', 'Réponse : D1 A · Réponse : D2 B', 'Réponse : Réponse : D1 A',
    'D1 A · Réponse : D2 B', 'D1 A\nRéponse : D2 B', 'Ma réponse : D1 A', 'Réponse D1 A', 'Réponses : D1 A', 'Re: D1 A',
    'Réponse : D1 A merci', 'Réponse : D1 a', 'Réponse ; D1 A', 'Réponse :: D1 A', 'RéponseD1 A']) {
    assert.deepEqual(parseResponseLine(text), [], JSON.stringify(text));
  }
});
