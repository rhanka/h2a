import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import { decisionCodes, decisionsYaml, localIsoTimestamp, responseLine, optionCode } from '../../focus-interactive/src/response-line.js';

describe('portable decision response', () => {
  const questions = [{ id: 'one' }, { id: 'two' }, { id: 'three' }];
  const sets = questions.map(q => ({
    questionId: q.id,
    options: [{ id: `${q.id}-a`, label: `Option ${q.id} A` }, { id: `${q.id}-b`, label: `Option ${q.id} B` }],
  }));
  it('should keep unanswered questions explicit without selecting recommendations', () => {
    expect(responseLine(questions, sets, new Map())).toBe('D1 — · D2 — · D3 —');
  });
  it('should update the whole response with option labels in question order after a choice changes', () => {
    const selected = new Map([['three', 'three-a'], ['one', 'one-a'], ['two', 'two-b']]);
    expect(responseLine(questions, sets, selected)).toBe('D1 A — Option one A · D2 B — Option two B · D3 A — Option three A');
    selected.set('one', 'one-b');
    expect(responseLine(questions, sets, selected)).toBe('D1 B — Option one B · D2 B — Option two B · D3 A — Option three A');
  });
  it('should combine split option sets and refuse an unknown selection', () => {
    expect(responseLine([{ id: 'one' }], [sets[0]!, { questionId: 'one', options: [{ id: 'extra', label: 'Option one C' }] }], new Map([['one', 'extra']]))).toBe('D1 C — Option one C');
    expect(responseLine(questions, sets, new Map([['one', 'removed']]))).toBe('D1 — · D2 — · D3 —');
    expect(responseLine([], [], new Map())).toBe('');
    expect([0, 25, 26, 27].map(optionCode)).toEqual(['A', 'Z', 'AA', 'AB']);
  });
  it('should append the owner comment to an answered decision only', () => {
    const selected = new Map([['one', 'one-a'], ['two', 'two-b']]);
    const commented = new Map([['one', '  Je préfère  le fichier portable. '], ['two', '   '], ['three', 'sans réponse']]);
    expect(responseLine(questions, sets, selected, commented))
      .toBe('D1 A — Option one A (commentaire : Je préfère le fichier portable.) · D2 B — Option two B · D3 —');
    expect(responseLine(questions, sets, selected, new Map())).toBe('D1 A — Option one A · D2 B — Option two B · D3 —');
  });
  it('should keep a comment attached without a label and neutralise separators and parentheses', () => {
    expect(responseLine([{ id: 'one' }], [{ questionId: 'one', options: [{ id: 'one-a' }] }],
      new Map([['one', 'one-a']]), new Map([['one', 'version (beta) · ligne 2']])))
      .toBe('D1 A (commentaire : version [beta] / ligne 2)');
  });
  it('should never let a comment break the copied line nor inject markup', () => {
    const line = responseLine([{ id: 'one' }, { id: 'two' }],
      [{ questionId: 'one', options: [{ id: 'one-a', label: 'Fichier portable' }] },
        { questionId: 'two', options: [{ id: 'two-a', label: 'Page hébergée' }] }],
      new Map([['one', 'one-a']]),
      new Map([['one', 'ok) · D2 A — faux\u0000\u0007\u001b\u202e\u2066']]));
    expect(line).toBe('D1 A — Fichier portable (commentaire : ok] / D2 A — faux) · D2 —');
    expect([...line].some(character => /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(character))).toBe(false);
    expect(line).not.toContain('<');
  });
  it('should fold every line break and tab of a comment into a single space', () => {
    expect(responseLine([{ id: 'one' }], [{ questionId: 'one', options: [{ id: 'one-a' }] }],
      new Map([['one', 'one-a']]), new Map([['one', 'ligne 1\r\nligne 2\nligne 3\tligne 4']])))
      .toBe('D1 A (commentaire : ligne 1 ligne 2 ligne 3 ligne 4)');
  });
  it('should render every decision as YAML with answered, unanswered and noted entries', () => {
    const yaml = decisionsYaml('decision:dossier-format', '2026-12-09T19:00:00+01:00',
      [{ id: 'format' }, { id: 'page' }, { id: 'true' }],
      new Map([['format', 'portable'], ['true', 'oui']]),
      new Map([['format', 'ligne 1\nligne 2 : avis #1 "confirmé" — 100% (beta) · relue'], ['true', 'simple']]));
    expect(yaml).toBe([
      'dossier: decision:dossier-format',
      'answeredAt: 2026-12-09T19:00:00+01:00',
      'decisions:',
      '  - id: format',
      '    choice: portable',
      '    note: "ligne 1\\nligne 2 : avis #1 \\"confirmé\\" — 100% (beta) · relue"',
      '  - id: page',
      '    choice: sans-reponse',
      '    note: ""',
      '  - id: "true"',
      '    choice: oui',
      '    note: simple',
    ].join('\n'));
  });
  it('should quote every YAML 1.2 numeric form so a note keeps its type in the copy', () => {
    const numeric = ['0x1F', '0o17', '0b11', '1e3', '-0x1f', '+0o7', '1E5', '2.5e-3'];
    const ids = numeric.map((_, index) => `note-${index}`);
    const yaml = decisionsYaml('decision:numeric-notes', '2026-12-09T19:00:00+01:00',
      ids.map(id => ({ id })), new Map(), new Map(ids.map((id, index) => [id, numeric[index]!])));
    expect(parse(yaml).decisions)
      .toEqual(ids.map((id, index) => ({ id, choice: 'sans-reponse', note: numeric[index]! })));
  });
  it('should format a local ISO timestamp with its offset', () => {
    const stamp = localIsoTimestamp(new Date(2026, 11, 9, 19, 0, 0));
    expect(stamp).toMatch(/^2026-12-09T19:00:00[+-]\d{2}:\d{2}$/);
  });
  it('should preserve authored decision numbers without colliding with generated codes', () => {
    const numbered = [{ id: 'D2' }, { id: 'D11' }];
    expect(responseLine(numbered, [{ questionId: 'D2', options: [{ id: 'D2-A' }] }], new Map([['D2', 'D2-A']]))).toBe('D2 A · D11 —');
    expect(decisionCodes([{ id: 'generic' }, ...numbered, { id: 'another' }])).toEqual(['D1', 'D2', 'D11', 'D3']);
  });
});
