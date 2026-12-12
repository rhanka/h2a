import { readFileSync } from 'node:fs';

const ecosystemSection = new URL('./fixtures/ecosystem.section.json', import.meta.url);

export const ecosystemDiagram = () => JSON.parse(readFileSync(ecosystemSection, 'utf8'));

export function withEcosystemDiagram(doc) {
  doc.sections.splice(1, 0, ecosystemDiagram());
  return doc;
}
