/**
 * Blocking gates on the static SVG drawings returned by the DS
 * `renderDossierDiagramSvg`. A dossier is never produced when a diagram:
 * - lost its authored r7 card types (generic-card fallback),
 * - has no real narrow (phone) view,
 * - or was refused by the DS (label overflow, workflow family guard, ...).
 */

/** Architecture profiles drawn with r7 component cards. */
const R7_CARD_PROFILES = new Set(['archimate@2', 'generic@2']);
const PRESENTATION_NAMESPACE = 'sentropic:diagram-presentation';
/** r7 card anatomies: `v1` frozen box and `v2` compact component card. */
const ANATOMY_SIZES = { v1: '460x200', v2: '352x154' };
/** The narrow view must fit a phone column. */
export const PHONE_MAX_WIDTH = 430;
/** Above this width a narrow view is a desktop drawing, unreadable on a phone. */
export const NARROW_MAX_WIDTH = 900;

export class FocusDiagramGateError extends Error {
  constructor(sectionId, code, message, diagnostics = []) {
    super(message);
    this.name = 'FocusDiagramGateError';
    this.sectionId = sectionId;
    this.code = code;
    // Same shape as the DS diagnostics, so MCP refusals stay structured.
    this.diagnostics = diagnostics;
  }
}

/** Parse the root viewBox of a standalone SVG string. */
export function svgViewBox(svg) {
  const match = typeof svg === 'string' ? /<svg\b[^>]*?\bviewBox="([^"]+)"/u.exec(svg) : null;
  if (match === null) return null;
  const values = match[1].trim().split(/[\s,]+/u).map(Number);
  if (values.length !== 4 || values.some(value => !Number.isFinite(value))) return null;
  return { raw: match[1].trim(), width: values[2], height: values[3] };
}

/** r7 cards drawn in one SVG, keyed by entity id. */
export function diagramCards(svg) {
  const cards = new Map();
  for (const match of svg.matchAll(/<svg\b([^>]*)\bclass="st-diagramCard"([^>]*)>([\s\S]*?)<\/svg>/gu)) {
    const attributes = `${match[1]} ${match[2]}`;
    const entity = /\bdata-entity="([^"]+)"/u.exec(attributes)?.[1];
    if (entity === undefined) continue;
    const width = /\bwidth="([^"]+)"/u.exec(attributes)?.[1];
    const height = /\bheight="([^"]+)"/u.exec(attributes)?.[1];
    const body = match[3];
    cards.set(entity, {
      size: `${width}x${height}`,
      icon: /\bdata-diagram-icon="([^"]+)"/u.exec(body)?.[1] ?? '',
      kicker: body.includes('class="st-diagramCard-kicker"'),
      body: body.includes('class="st-diagramCard-body"'),
    });
  }
  return cards;
}

function presentationOf(scene) {
  const extension = (scene.extensions ?? []).find(item => item?.namespace === PRESENTATION_NAMESPACE);
  if (extension === undefined || typeof extension.source !== 'string') return undefined;
  try { return JSON.parse(extension.source); } catch { return undefined; }
}

function authoredEntry(presentation, entityId) {
  const entries = presentation?.entities ?? {};
  return entries[entityId] ?? entries[`occurrence:e.${entityId.slice('entity:'.length)}`];
}

const nameOf = (scene, entityId) => {
  const value = scene.entities?.[entityId]?.attributes?.name?.value;
  return typeof value === 'string' && value !== '' ? `${entityId} « ${value} »` : entityId;
};

/** Gate 1: every r7 component card keeps its authored card type, icon and text. */
function checkCardTypes(sectionId, scene, svg) {
  const cards = diagramCards(svg);
  const zones = new Set([...svg.matchAll(/class="st-diagramZone[^"]*"[^>]*\bdata-entity="([^"]+)"/gu)].map(match => match[1]));
  const presentation = presentationOf(scene);
  const problems = [];
  const report = (entityId, message) => problems.push({ code: 'diagram-generic-card', ...(entityId ? { entityId } : {}), message });
  for (const entityId of Object.keys(scene.entities ?? {})) {
    const card = cards.get(entityId);
    if (card === undefined) {
      if (!zones.has(entityId)) report(entityId, `${nameOf(scene, entityId)} has no r7 card`);
      continue;
    }
    const entry = authoredEntry(presentation, entityId);
    const anatomy = entry?.anatomy ?? presentation?.anatomy;
    if (anatomy !== undefined && ANATOMY_SIZES[anatomy] !== card.size) {
      report(entityId, `${nameOf(scene, entityId)} is drawn ${card.size} instead of the ${anatomy} card (${ANATOMY_SIZES[anatomy]})`);
    }
    if (entry?.icon !== undefined && entry.icon !== card.icon) {
      report(entityId, `${nameOf(scene, entityId)} shows icon "${card.icon}" instead of "${entry.icon}"`);
    }
    if (entry?.text?.kicker && !card.kicker) report(entityId, `${nameOf(scene, entityId)} lost its kicker`);
    if (entry?.text?.body && !card.body) report(entityId, `${nameOf(scene, entityId)} lost its body text`);
  }
  const drawn = [...cards.values()];
  if (drawn.length >= 2 && new Set(drawn.map(card => card.icon)).size === 1 && drawn.every(card => !card.body)) {
    report(undefined, `all ${drawn.length} components are the same generic card (icon "${drawn[0].icon}", empty body)`);
  }
  if (problems.length > 0) {
    throw new FocusDiagramGateError(sectionId, 'diagram-generic-card',
      `Diagram "${sectionId}": generic-card fallback, the r7 card types are not rendered: ${problems.map(problem => problem.message).join('; ')}. ` +
      `Declare the component card types in the ${PRESENTATION_NAMESPACE} extension (anatomy v1/v2, icon, kicker, body) and rebuild.`,
      problems);
  }
}

/** Gate 2: the narrow (phone) drawing really is narrow. */
function checkNarrowView(sectionId, wide, narrow) {
  const identical = narrow.raw === wide.raw;
  if (narrow.width > NARROW_MAX_WIDTH || (identical && narrow.width > PHONE_MAX_WIDTH)) {
    throw new FocusDiagramGateError(sectionId, 'diagram-narrow-missing',
      `Diagram "${sectionId}": the narrow (phone) view is ${Math.round(narrow.width)} px wide` +
      `${identical ? ', identical to the wide view' : ''} (limit ${NARROW_MAX_WIDTH} px, phone ${PHONE_MAX_WIDTH} px): unreadable on a phone. ` +
      'Place the zones in ds-layout-hints@2 stage columns (more than two root zones) so the DS stacks them, and rebuild.');
  }
}

/**
 * Check one `renderDossierDiagramSvg` result. Throws a FocusDiagramGateError
 * naming the section; returns the measured viewBoxes otherwise.
 */
export function checkDiagramDrawing(sectionId, scene, result) {
  const views = {};
  for (const variant of ['narrow', 'wide']) {
    for (const state of ['expandedSvg', 'foldedSvg']) {
      const box = svgViewBox(result?.[variant]?.[state]);
      if (box === null) {
        throw new FocusDiagramGateError(sectionId, 'diagram-svg-invalid',
          `Diagram "${sectionId}": the DS renderer returned no ${variant} ${state === 'expandedSvg' ? 'expanded' : 'folded'} SVG drawing.`);
      }
      views[`${variant}.${state}`] = box;
    }
  }
  const profiles = Array.isArray(scene?.profileRefs) ? scene.profileRefs : [];
  const r7Cards = profiles.length > 0 && profiles.every(profile => R7_CARD_PROFILES.has(profile));
  if (r7Cards) {
    checkCardTypes(sectionId, scene, result.wide.expandedSvg);
    checkNarrowView(sectionId, views['wide.expandedSvg'], views['narrow.expandedSvg']);
  }
  return { r7Cards, views };
}

/** Turn a DS refusal into one clear author-facing message naming the section. */
export function explainDiagramError(section, error) {
  if (error instanceof FocusDiagramGateError) return error;
  const diagnostics = Array.isArray(error?.diagnostics) ? error.diagnostics : [];
  const overflow = diagnostics.filter(item => item?.code === 'card-overflow' || item?.code === 'zone-overflow');
  if (error?.code === 'diagram-layout-refused' && overflow.length > 0) {
    const labels = [...new Set(overflow.map(item => {
      const entityId = item.entityId ?? (typeof item.refs?.[0] === 'string' ? item.refs[0].replace(/^occurrence:e\./u, 'entity:') : undefined);
      const slot = item.slot ?? item.details?.slot;
      const label = entityId === undefined ? item.code : nameOf(section.scene ?? {}, entityId);
      return `${item.code} ${label}${slot ? ` (${slot})` : ''}`;
    }))];
    return new FocusDiagramGateError(section.id, 'diagram-label-overflow',
      `Diagram "${section.id}": the DS refuses labels that overflow their card or zone: ${labels.join('; ')}. Shorten these labels and rebuild.`,
      diagnostics);
  }
  const message = error instanceof Error ? error.message : String(error);
  const named = message.startsWith(`Diagram "${section.id}"`) ? message : `Diagram "${section.id}": ${message}`;
  return new FocusDiagramGateError(section.id, typeof error?.code === 'string' ? error.code : 'diagram-refused', named, diagnostics);
}

/** Make the ids of one inline SVG unique on the page (four drawings per diagram). */
export function scopeSvgIds(svg, scope) {
  const ids = new Set([...svg.matchAll(/\sid="([^"]+)"/gu)].map(match => match[1]));
  let scoped = svg;
  for (const id of ids) {
    const next = `${id}--${scope}`;
    scoped = scoped.split(`id="${id}"`).join(`id="${next}"`)
      .split(`url(#${id})`).join(`url(#${next})`)
      .split(`href="#${id}"`).join(`href="#${next}"`);
  }
  return scoped;
}
