import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import * as E from '@sentropic/focus/editing';
import { assertDecisionDossierDocument, validateDecisionDossierDocument } from '@sentropic/focus/validate';
const consumer = await import('../../dist/focus-feedback.js');
const production = { producerId: 'producer:test', generationId: 'generation:test', requestId: 'request:test' };
// A decision dossier carries at least one figure (P13), and this fixture is an authored baseline
// admitted by `retainFocusBaseline` → `assertDecisionDossierDocument`, so it carries its figure.
// The carrier is the v2 annex table: v1 has no `annexes` envelope.
export const doc = () => ({ schemaVersion: 2, ref: 'decision:manual', subject: 'Synthetic', title: 'Synthetic manual return', hash: 'opaque', cursor: '1', sections: [
  { kind: 'prose', id: 'p', targetRef: 'p', markdown: 'A\n\nX' },
], interactions: [], provenance: { source: '/never/open/this', readAt: '2026-10-18T12:00:00Z' }, amendmentTrace: [],
  sources: [], citations: [], evidenceGroups: [], annexes: [{
    id: 't-synthetic', title: 'Synthetic figure', summary: 'One table figure for the synthetic baseline.',
    backRefs: [], blocks: [{ kind: 'table', columns: ['Field', 'Value'], rows: [['Section', 'A'], ['Section', 'X']] }],
  }] });
// While adding a figure to a recorded fixture, a dossier was moved to `schemaVersion: 2`. That v2
// move is invisible to the assertion below, which only reads `schemaVersion`:
// `assertDecisionDossierDocument` admits v2 only because a section is a `diagram` or an `image` that
// resolves to a valid source, or because an annex carries a rendered `table`, not because of the
// version field. Instead of a test that assumes it, this function admits the fixture explicitly,
// so a regression on the illustration carrier fails here on the illustration it lost, not as an
// unrelated anchor test.
export function assertAdmitted(value) {
  assert.equal(assertDecisionDossierDocument(value).schemaVersion, 2);
  const refused = validateDecisionDossierDocument({ ...value,
    sections: value.sections.filter(section => section.kind !== 'diagram' && section.kind !== 'image'),
    annexes: value.annexes.map(annex => ({ ...annex, blocks: [] })) });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.issues.map(issue => issue.code), ['missing_illustration']);
  return value;
}
export function fixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'focus-feedback-'));
  try {
    const source = join(root, 'source.json'), stateDir = join(root, 'state'); writeFileSync(source, JSON.stringify(assertAdmitted(doc())));
    const retained = consumer.retainFocusBaseline({ source, stateDir, production });
    const freeze = (texts, previous, returnId = 'R1') => {
      const base = E.readParagraphs(retained.document, retained.manifest), draft = structuredClone(base);
      for (const [index, text] of Object.entries(texts)) draft[Number(index)].text = text;
      return E.freezeReturn({ document: retained.document, manifest: retained.manifest, production, scope: null, answers: [], notes: [{ targetRef: 'p', text: '  note\n\n' }],
        transactions: [E.diffParagraphs(base, draft, 'tx')], returnId, capturedAt: '2026-10-18T12:00:00Z', previous });
    };
    const consume = (value, options = {}) => { const path = join(root, 'return.json'); writeFileSync(path, E.encodeReturn(value)); return consumer.importFocusFeedback({ stateDir, input: path, ...options }); };
    return fn({ root, source, stateDir, retained, freeze, consume, production, consumer });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
