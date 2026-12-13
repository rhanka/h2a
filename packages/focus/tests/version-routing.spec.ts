import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { evidenceFixture } from '../../h2a/focus-kit/test/evidence-fixtures.mjs';
import { resolveDocumentSchemaId } from '../src/artifact/manifest.js';
import {
  DOSSIER_V2_1_SCHEMA_ID,
  validateDecisionDossierDocument,
  validateFocusDocument,
} from '../src/validation/index.js';
import { decisionDossierFixture } from './fixture.data.js';

const require = createRequire(import.meta.url);
const minimal = (schemaVersion: number) => ({
  ref: 'dossier:orchard', subject: 'orchard', title: 'Orchard plan', hash: 'snapshot', cursor: 'start',
  sections: [],
  interactions: [], provenance: { source: 'example:orchard', readAt: '2026-01-01T00:00:00Z' }, amendmentTrace: [],
  schemaVersion, sources: [], citations: [], evidenceGroups: [], annexes: [],
});
const component = { kind: 'component', id: 'card', component: 'Card', props: {} };
const diagram = { kind: 'diagram', id: 'map', targetRef: 'map', syntax: 'mermaid', source: 'graph TD; A-->B', alt: 'Orchard paths' };

describe('v2.1 decision dossier routing', () => {
  it.each([decisionDossierFixture, evidenceFixture()])('preserves a historical fixture', doc => {
    expect(validateDecisionDossierDocument(doc)).toEqual({ ok: true, value: doc });
    expect(validateDecisionDossierDocument({ ...doc, extra: true })).toMatchObject({
      ok: false, issues: [{ path: '$.extra', code: 'unknown_field' }],
    });
  });

  it('validates a minimal dossier and retains its explicit version in the manifest', () => {
    const input = minimal(2.1);
    const result = validateDecisionDossierDocument(input);
    expect(result).toEqual({ ok: true, value: input });
    if (result.ok) expect(resolveDocumentSchemaId(result.value)).toBe(DOSSIER_V2_1_SCHEMA_ID);
  });

  it('refuses unknown versions and keeps reports on version 2', () => {
    expect(validateDecisionDossierDocument(minimal(2.3))).toMatchObject({
      ok: false, issues: [{ path: '$.schemaVersion', code: 'unsupported_version' }],
    });
    expect(validateFocusDocument({ ...minimal(2.1), kind: 'report' })).toMatchObject({
      ok: false, issues: [{ path: '$.schemaVersion', code: 'unsupported_version' }],
    });
  });

  it('validates component sections against an approved snapshot in v2.1 and refuses them in v2.0', () => {
    const missingSnap = validateDecisionDossierDocument({ ...minimal(2.1), sections: [component] });
    expect(missingSnap.ok).toBe(false);
    if (!missingSnap.ok) expect(missingSnap.issues.some(i => i.code === 'SNAPSHOT_REF_MISMATCH')).toBe(true);
    const noApproved = validateDecisionDossierDocument({
      ...minimal(2.1),
      contractSnapshot: { id: 'sentropic.focus.preact', version: '1.0.0', digest: `sha256:${'0'.repeat(64)}` },
      sections: [component],
    });
    expect(noApproved.ok).toBe(false);
    if (!noApproved.ok) expect(noApproved.issues.some(i => i.code === 'COMPONENT_UNKNOWN')).toBe(true);
    expect(validateDecisionDossierDocument({ ...minimal(2), sections: [component] }).ok).toBe(false);
    // #878 makes figures optional in every dossier version.
    const input = minimal(2);
    expect(validateDecisionDossierDocument(input)).toEqual({ ok: true, value: input });
  });

  it('compiles against the frozen v2.0 schema and closes the new route', () => {
    const Ajv2020 = require('ajv/dist/2020.js');
    const historical = require('../schemas/decision-dossier-document.v2.0.schema.json');
    const schema = require('../schemas/decision-dossier-document.v2.1.schema.json');
    const extended = require('../schemas/decision-dossier-document.v2.schema.json');
    const ajv = new Ajv2020({ strict: false }).addSchema([historical, extended]);
    const validate = ajv.compile(schema);
    expect(validate(minimal(2.1)), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(minimal(2))).toBe(false);
    expect(ajv.getSchema(historical.$id)(minimal(2.1))).toBe(false);
    expect(validate({ ...minimal(2.1), extra: true })).toBe(false);
    expect(validate({ ...minimal(2.1), sections: [component] })).toBe(false);
    const inline = { ...minimal(2.1), sections: [diagram] };
    expect(validate(inline)).toBe(true);
    expect(validateDecisionDossierDocument(inline).ok).toBe(true);
    const opaque = { ...inline, sections: [{ ...diagram, scene: { arbitrary: true } }] };
    expect(validate(opaque)).toBe(false);
    expect(validateDecisionDossierDocument(opaque).ok).toBe(false);
  });
});
