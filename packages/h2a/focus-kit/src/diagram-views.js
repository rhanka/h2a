import { canonicalJson } from '@sentropic/focus/editing';
// renderDossierDiagramSvg (./diagram-svg) is these two DS calls; they are composed here so the wide
// layout also yields the views.json companion without laying the scene out a second time.
// A test asserts the drawings are byte-identical to renderDossierDiagramSvg (generic@1 reuses its wide
// drawing for the narrow view, see below).
import { FOCUS_NARROW_TARGET_WIDTH, diagramGeometryDiagnostics, prepareDossierDiagram } from '../node_modules/@sentropic/design-system-elements/dist/focus-diagrams/diagram-layout.js';
import { resolveDossierScene } from '../node_modules/@sentropic/design-system-elements/dist/focus-diagrams/diagram-source.js';
import { checkArchitectureChain, checkDiagramDrawing, checkDiagramGeometry, checkProcessActorFlow, checkWorkflowBranches, explainDiagramError, scopeSvgIds, svgViewBox } from './diagram-gates.js';

export { renderDossierDiagramSvg } from '@sentropic/design-system-elements/diagram-svg';
export { FOCUS_NARROW_TARGET_WIDTH, diagramGeometryDiagnostics };
export { FocusDiagramGateError, checkArchitectureChain, checkDiagramDrawing, checkDiagramGeometry, checkProcessActorFlow, checkWorkflowBranches, diagramCards, svgViewBox, PHONE_MAX_WIDTH, NARROW_MAX_WIDTH, OWNER_NARROW_CHECK_WIDTH } from './diagram-gates.js';

/** The DS package that draws every dossier diagram (pinned in the kit lockfile). */
export const DIAGRAM_RENDERER = { name: '@sentropic/design-system-elements', entry: './diagram-svg', version: __DS_ELEMENTS_VERSION__ };

const INTENT_NS = 'sentropic:diagram-intent';
function stripIntentExt(scene) {
  if (!scene || !Array.isArray(scene.extensions) || !scene.extensions.some(e => e?.namespace === INTENT_NS)) {
    return { dsScene: scene, intentExts: [] };
  }
  const intentExts = scene.extensions.filter(e => e?.namespace === INTENT_NS);
  return { dsScene: { ...scene, extensions: scene.extensions.filter(e => e?.namespace !== INTENT_NS) }, intentExts };
}

/** Resolve and validate the section scene (Mermaid, ecosystem macro or embedded scene), without layout. */
export function resolveDiagramScene(section) {
  try {
    const { dsScene, intentExts } = stripIntentExt(section.scene);
    const dsSection = intentExts.length > 0 ? { ...section, scene: dsScene } : section;
    const raw = resolveDossierScene(dsSection);
    const resolved = JSON.parse(canonicalJson(intentExts.length > 0 ? { ...raw, extensions: [...(raw.extensions ?? []), ...intentExts] } : raw));
    checkProcessActorFlow(section.id, resolved);
    return resolved;
  } catch (error) {
    throw explainDiagramError(section, error, FOCUS_NARROW_TARGET_WIDTH);
  }
}

const isGeneric1 = scene => Array.isArray(scene?.profileRefs) && scene.profileRefs.length === 1 && scene.profileRefs[0] === 'generic@1';

/** The renderDossierDiagramSvg result shape, plus the DS views of the wide layout. */
function layoutDiagram(section) {
  const { dsScene } = stripIntentExt(section.scene);
  const wide = prepareDossierDiagram(section.id, section.alt, dsScene);
  // generic@1 refuses extensions, so it never carries the ds-layout-hints stage columns that enable
  // the DS phone restack: its DS narrow layout is the wide layout at another zoom. Reuse the wide
  // drawing (scaled to the phone column by the page) instead of laying the scene out twice more.
  const narrow = isGeneric1(dsScene) ? wide
    : prepareDossierDiagram(section.id, section.alt, dsScene, { targetWidth: FOCUS_NARROW_TARGET_WIDTH });
  return {
    result: {
      narrow: { expandedSvg: narrow.expanded.svg, foldedSvg: narrow.folded.svg },
      wide: { expandedSvg: wide.expanded.svg, foldedSvg: wide.folded.svg },
    },
    drawings: {
      narrow: { expanded: narrow.expanded, folded: narrow.folded },
      wide: { expanded: wide.expanded, folded: wide.folded },
    },
    views: { expanded: wide.expanded.result.view, folded: wide.folded.result.view },
  };
}

/**
 * Draw one resolved section with the DS renderer (narrow and wide, expanded and
 * folded) and run the blocking gates. Throws a FocusDiagramGateError naming the
 * section; nothing falls back to another engine. Returns the page drawing and
 * the views.json entry, plus the non-blocking workflow warnings of the section.
 */
export function drawDiagram(section) {
  checkProcessActorFlow(section.id, section.scene);
  checkArchitectureChain(section);
  const warnings = checkWorkflowBranches(section);
  let laid;
  try {
    laid = layoutDiagram(section);
  } catch (error) {
    throw explainDiagramError(section, error, FOCUS_NARROW_TARGET_WIDTH);
  }
  const { result, drawings } = laid;
  const narrowGeometry = [
    ...diagramGeometryDiagnostics(drawings.narrow.expanded),
    ...(drawings.narrow.folded === drawings.narrow.expanded ? [] : diagramGeometryDiagnostics(drawings.narrow.folded)),
  ];
  const narrowWidth = drawings.narrow.expanded?.scene?.bounds?.width
    ?? svgViewBox(result.narrow.expandedSvg)?.width
    ?? FOCUS_NARROW_TARGET_WIDTH;
  checkDiagramGeometry(section.id, narrowGeometry, narrowWidth);
  const { views } = checkDiagramDrawing(section.id, section.scene, result);
  const scope = section.id.replace(/[^A-Za-z0-9_-]/gu, '_');
  const variant = name => {
    const foldable = result[name].foldedSvg !== result[name].expandedSvg;
    return {
      width: views[`${name}.expandedSvg`].width,
      expandedSvg: scopeSvgIds(result[name].expandedSvg, `${scope}-${name}-e`),
      ...(foldable ? { foldedSvg: scopeSvgIds(result[name].foldedSvg, `${scope}-${name}-f`), foldedWidth: views[`${name}.foldedSvg`].width } : {}),
    };
  };
  return {
    drawing: { narrow: variant('narrow'), wide: variant('wide') },
    entry: { scene: section.scene, views: laid.views },
    warnings,
  };
}

/** Raw DS drawings of one resolved section, for parity checks against renderDossierDiagramSvg. */
export function layoutDiagramSvg(section) {
  return layoutDiagram(section).result;
}
