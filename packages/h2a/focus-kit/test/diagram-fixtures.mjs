import { readFileSync } from 'node:fs';
import { evidenceFixture } from './evidence-fixtures.mjs';
import { extension } from './parity-corpus.mjs';

const ecosystemSection = new URL('./fixtures/ecosystem.section.json', import.meta.url);

export const ecosystemDiagram = () => JSON.parse(readFileSync(ecosystemSection, 'utf8'));

export function atlasWorkflowDiagram() {
  const profile = 'generic@2';
  const steps = [['review', 'Vérifier', 'Relire le dossier'], ['approve', 'Valider', 'Confirmer la décision'], ['publish', 'Publier', 'Ouvrir la version validée']];
  const entities = Object.fromEntries(steps.map(([step, name]) => {
    const id = `entity:${step}`;
    return [id, { id, profile, type: 'node', attributes: { name: { kind: 'text', value: name } } }];
  }));
  const presentation = { anatomy: 'v2', entities: Object.fromEntries(steps.map(([id, title, body]) =>
    [`entity:${id}`, { text: { kicker: 'Étape', title, body } }])) };
  const columns = steps.map(([id]) => id);
  const hints = { vocabulary: 'ds-layout-hints@2', mode: 'stage-columns', grids: { root: {
    stage_columns: columns, transverse_bands: [{ id: 'workflow', items: Object.keys(entities) }],
    cells: Object.fromEntries(columns.map(id => [`entity:${id}`, { column: id }])),
  } } };
  return {
    kind: 'diagram', id: 'workflow', targetRef: 'workflow', syntax: 'mermaid',
    source: 'Étapes de publication.', alt: 'Vérifier le dossier avant de le publier.',
    scene: {
      documentId: 'document:workflow', schemaVersion: { major: 1, minor: 1 }, revision: 0,
      profileRefs: [profile], typeDefinitions: {}, entities, ports: {}, resources: {},
      relations: {
        'relation:approve': { id: 'relation:approve', profile, type: 'link',
          endpoints: [{ role: 'source', target: 'entity:review' }, { role: 'target', target: 'entity:approve' }],
          attributes: { label: { kind: 'text', value: 'puis' } } },
        'relation:publish': { id: 'relation:publish', profile, type: 'link',
          endpoints: [{ role: 'source', target: 'entity:approve' }, { role: 'target', target: 'entity:publish' }],
          attributes: { label: { kind: 'text', value: 'puis' } } },
      },
      extensions: [
        extension('sentropic:diagram-presentation', JSON.stringify(presentation)),
        extension('sentropic:ds-layout-hints', JSON.stringify(hints)),
      ],
    },
  };
}

export function withEcosystemDiagram(doc) {
  doc.sections.splice(1, 0, ecosystemDiagram());
  return doc;
}

export function evidenceDiagramFixture() {
  return withEcosystemDiagram(evidenceFixture());
}
