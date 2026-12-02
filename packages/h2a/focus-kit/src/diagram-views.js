import { buildDossierViews } from '@sentropic/design-system-elements/dossier-views';
import { renderDossierDiagramSvg } from '@sentropic/design-system-elements/diagram-svg';
import { diagramDossier } from './diagram-dossier.js';
import { checkDiagramDrawing, explainDiagramError, scopeSvgIds } from './diagram-gates.js';

export { FocusDiagramGateError, checkDiagramDrawing, diagramCards, svgViewBox, PHONE_MAX_WIDTH, NARROW_MAX_WIDTH } from './diagram-gates.js';

/** The DS package that draws every dossier diagram (pinned in the kit lockfile). */
export const DIAGRAM_RENDERER = { name: '@sentropic/design-system-elements', entry: './diagram-svg', version: __DS_ELEMENTS_VERSION__ };

/** Resolve the section scene (Mermaid, ecosystem macro or embedded scene) and its DS views. */
export function prepareDiagram(dossier, section) {
  try {
    return buildDossierViews(diagramDossier(dossier, section), null).diagrams[section.id];
  } catch (error) {
    throw explainDiagramError(section, error);
  }
}

/**
 * Draw one resolved section with the DS `renderDossierDiagramSvg` (narrow and
 * wide, expanded and folded) and run the blocking gates. Throws a
 * FocusDiagramGateError naming the section; nothing falls back to another engine.
 */
export function renderDiagram(section) {
  let result;
  try {
    result = renderDossierDiagramSvg({ id: section.id, alt: section.alt, scene: section.scene });
  } catch (error) {
    throw explainDiagramError(section, error);
  }
  const { views } = checkDiagramDrawing(section.id, section.scene, result);
  const scope = section.id.replace(/[^A-Za-z0-9_-]/gu, '_');
  const variant = name => {
    const expanded = scopeSvgIds(result[name].expandedSvg, `${scope}-${name}-e`);
    const foldable = result[name].foldedSvg !== result[name].expandedSvg;
    return {
      width: views[`${name}.expandedSvg`].width,
      expandedSvg: expanded,
      ...(foldable ? { foldedSvg: scopeSvgIds(result[name].foldedSvg, `${scope}-${name}-f`), foldedWidth: views[`${name}.foldedSvg`].width } : {}),
    };
  };
  return { narrow: variant('narrow'), wide: variant('wide') };
}
