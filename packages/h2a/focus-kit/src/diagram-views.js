import { canonicalJson } from '@sentropic/focus/editing';
import { createProcessFlowExtension, hashContent, parseProcessFlowExtension, PROCESS_FLOW_EXTENSION_NAMESPACE } from '@sentropic/diagram-core';
// renderDossierDiagramSvg (./diagram-svg) is these two DS calls; they are composed here so the wide
// layout also yields the views.json companion without laying the scene out a second time.
// A test asserts the drawings are byte-identical to renderDossierDiagramSvg (generic@1 reuses its wide
// drawing for the narrow view, see below).
import { FOCUS_NARROW_TARGET_WIDTH, diagramGeometryDiagnostics, prepareDossierDiagram } from '../node_modules/@sentropic/design-system-elements/dist/focus-diagrams/diagram-layout.js';
import { PRESENTATION_EXTENSION_NAMESPACE, resolveDossierScene } from '../node_modules/@sentropic/design-system-elements/dist/focus-diagrams/diagram-source.js';
import { FocusDiagramGateError, checkDiagramDrawing, checkDiagramGeometry, checkProcessActorFlow, explainDiagramError, scopeSvgIds, svgViewBox } from './diagram-gates.js';

export { renderDossierDiagramSvg } from '@sentropic/design-system-elements/diagram-svg';
export { FOCUS_NARROW_TARGET_WIDTH, diagramGeometryDiagnostics };
export { FocusDiagramGateError, checkDiagramDrawing, checkDiagramGeometry, checkProcessActorFlow, diagramCards, svgViewBox, PHONE_MAX_WIDTH, NARROW_MAX_WIDTH, OWNER_NARROW_CHECK_WIDTH } from './diagram-gates.js';

/** The DS package that draws every dossier diagram (pinned in the kit lockfile). */
export const DIAGRAM_RENDERER = { name: '@sentropic/design-system-elements', entry: './diagram-svg', version: __DS_ELEMENTS_VERSION__ };

const INTENT_NS = 'sentropic:diagram-intent';
const isProcess = scene => scene?.profileRefs?.length === 1 && scene.profileRefs[0] === 'process@1';
const WORKFLOW_COLUMN_WIDTH = 992; // Focus content column at a 1440 px viewport.

function withFlowOptions(scene, options) {
  return { ...scene, extensions: [
    ...scene.extensions.filter(ext => ext.namespace !== PROCESS_FLOW_EXTENSION_NAMESPACE),
    createProcessFlowExtension(options),
  ] };
}

function splitPresentation(section) {
  const { scene } = section;
  const detached = scene?.extensions?.filter?.(ext => ext?.namespace === INTENT_NS ||
    (isProcess(scene) && ext?.namespace === PRESENTATION_EXTENSION_NAMESPACE)) ?? [];
  const palettes = detached.filter(ext => ext.namespace === PRESENTATION_EXTENSION_NAMESPACE);
  let tint;
  if (palettes.length) {
    try {
      const [ext] = palettes;
      const { palette } = JSON.parse(ext.source);
      if (palettes.length !== 1 || ext.schemaVersion !== '2' || ext.validation !== 'validated' ||
          ext.scope?.kind !== 'document' || Object.keys(ext.scope).length !== 1 ||
          Object.keys(ext).length !== 6 || hashContent(ext.source) !== ext.contentHash ||
          ext.source !== canonicalJson({ palette }) || !palette || Array.isArray(palette) ||
          typeof palette !== 'object' || !Object.values(palette).every(value => typeof value === 'string' && value.length)) {
        throw new Error('Invalid workflow palette');
      }
      if (Object.keys(palette).length) {
        const color = palette.background ?? Object.values(palette)[0];
        tint = /^#(?:[a-f\d]{3}|[a-f\d]{4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(color)
          ? color : 'var(--st-semantic-data-category1, #4e79a7)';
      }
    } catch {
      throw new FocusDiagramGateError(section.id, 'diagram-source-unsupported',
        `Diagram "${section.id}": invalid workflow palette extension.`);
    }
  }
  const dsScene = detached.length ? { ...scene, extensions: scene.extensions.filter(ext => !detached.includes(ext)) } : scene;
  return { dsScene, detached, tint };
}

/** Resolve and validate the section scene (Mermaid, ecosystem macro or embedded scene), without layout. */
export function resolveDiagramScene(section) {
  try {
    const { dsScene, detached } = splitPresentation(section);
    const dsSection = detached.length ? { ...section, scene: dsScene } : section;
    let raw = resolveDossierScene(dsSection);
    if (section.scene === undefined && isProcess(raw) && !parseProcessFlowExtension(raw)) {
      // The DS lowers Mermaid LR without a direction extension, which means auto-layout.
      raw = withFlowOptions(raw, { direction: 'LR' });
    }
    const resolved = JSON.parse(canonicalJson(detached.length ? { ...raw, extensions: [...(raw.extensions ?? []), ...detached] } : raw));
    checkProcessActorFlow(section.id, resolved);
    return resolved;
  } catch (error) {
    throw explainDiagramError(section, error, FOCUS_NARROW_TARGET_WIDTH);
  }
}

const isGeneric1 = scene => Array.isArray(scene?.profileRefs) && scene.profileRefs.length === 1 && scene.profileRefs[0] === 'generic@1';

/** The renderDossierDiagramSvg result shape, plus the DS views of the wide layout. */
function layoutDiagram(section, includeCompanion = false) {
  const { dsScene, tint } = splitPresentation(section);
  const workflow = isProcess(dsScene);
  const options = workflow ? parseProcessFlowExtension(dsScene) : undefined;
  const wideScene = workflow && (options || dsScene.extensions.length === 0) && options?.direction === undefined
    ? withFlowOptions(dsScene, { ...options, direction: 'LR' }) : dsScene;
  const wide = prepareDossierDiagram(section.id, section.alt, wideScene,
    workflow ? { targetWidth: WORKFLOW_COLUMN_WIDTH, workflowCards: true } : undefined);
  // generic@1 refuses extensions, so it never carries the ds-layout-hints stage columns that enable
  // the DS phone restack: its DS narrow layout is the wide layout at another zoom. Reuse the wide
  // drawing (scaled to the phone column by the page) instead of laying the scene out twice more.
  // A phone may restack a horizontal workflow to keep its labels readable.
  const narrowScene = options?.direction === 'LR' ? withFlowOptions(dsScene, { numbered: options.numbered }) : dsScene;
  const narrow = isGeneric1(dsScene) ? wide
    : prepareDossierDiagram(section.id, section.alt, narrowScene, { targetWidth: FOCUS_NARROW_TARGET_WIDTH, workflowCards: workflow });
  // The standalone DS reader recomputes and verifies the companion's geometry
  // with its pinned layout. The portable Focus page consumes the SVG above.
  const companion = workflow && includeCompanion ? prepareDossierDiagram(section.id, section.alt, dsScene) : wide;
  const paint = (drawing, desktop = false) => {
    const styles = [
      ...(desktop && workflow ? [`min-inline-size:${svgViewBox(drawing.svg).width * 0.8}px`] : []),
      ...(tint ? [`background-color:color-mix(in srgb, ${tint} 12%, transparent)`] : []),
    ];
    return styles.length ? drawing.svg.replace('<svg ', `<svg style="${styles.join(';')}" `) : drawing.svg;
  };
  return {
    result: {
      narrow: { expandedSvg: paint(narrow.expanded), foldedSvg: paint(narrow.folded) },
      wide: { expandedSvg: paint(wide.expanded, true), foldedSvg: paint(wide.folded, true) },
    },
    drawings: {
      narrow: { expanded: narrow.expanded, folded: narrow.folded },
      wide: { expanded: wide.expanded, folded: wide.folded },
    },
    views: { expanded: companion.expanded.result.view, folded: companion.folded.result.view },
  };
}

/**
 * Draw one resolved section with the DS renderer (narrow and wide, expanded and
 * folded) and run the blocking gates. Throws a FocusDiagramGateError naming the
 * section; nothing falls back to another engine. Returns the page drawing and
 * the views.json entry.
 */
export function drawDiagram(section, includeCompanion = true) {
  checkProcessActorFlow(section.id, section.scene);
  let laid;
  try {
    laid = layoutDiagram(section, includeCompanion);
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
  };
}

/** Raw DS drawings of one resolved section, for parity checks against renderDossierDiagramSvg. */
export function layoutDiagramSvg(section) {
  return layoutDiagram(section).result;
}
