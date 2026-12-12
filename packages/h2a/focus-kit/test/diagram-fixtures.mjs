import { readFileSync } from 'node:fs';

const ecosystemSection = new URL('./fixtures/ecosystem.section.json', import.meta.url);

export const ecosystemDiagram = () => JSON.parse(readFileSync(ecosystemSection, 'utf8'));

export function withEcosystemDiagram(doc) {
  const diagram = ecosystemDiagram();
  if (!doc.sections.some(section => section.kind === diagram.kind && section.id === diagram.id)) {
    doc.sections.splice(1, 0, diagram);
  }
  return doc;
}
