import { buildDossierViews } from '@sentropic/design-system-elements/dossier-views';
import { diagramDossier } from './diagram-dossier.js';

export function prepareDiagram(dossier, section) {
  return buildDossierViews(diagramDossier(dossier, section), null).diagrams[section.id];
}
