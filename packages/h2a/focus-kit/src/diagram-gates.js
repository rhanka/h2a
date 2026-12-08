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
/** Owner phone zoom check width (R4). */
export const OWNER_NARROW_CHECK_WIDTH = 412;
/** Above this width a narrow view is a desktop drawing, unreadable on a phone. */
export const NARROW_MAX_WIDTH = 900;
/** Geometry diagnostics reported by DS `diagramGeometryDiagnostics`. */
const GEOMETRY_DIAGNOSTIC_CODES = new Set(['card-outside-zone', 'zone-outside-viewbox', 'label-outside-viewbox']);
/** Actor role terms (FR + EN) that indicate an actor-to-actor sequence instead of a step workflow. */
const WORKFLOW_ACTOR_TERMS = new Set([
  'actor', 'actors', 'acteur', 'acteurs',
  'user', 'users', 'utilisateur', 'utilisateurs',
  'owner', 'owners', 'proprietaire', 'proprietaires',
  'client', 'clients', 'agent', 'agents',
  'operator', 'operators', 'operateur', 'operateurs',
  'conductor', 'conductors', 'conducteur', 'conducteurs',
  'reviewer', 'reviewers', 'relecteur', 'relecteurs',
  'builder', 'builders', 'worker', 'workers',
  'human', 'humain', 'browser', 'navigateur',
  'participant', 'participants', 'admin', 'administrateur',
  'approver', 'approbateur',
]);
/** Message-exchange verbs (FR + EN) typical of actor-to-actor sequences. */
const WORKFLOW_EXCHANGE_VERBS = new Set([
  'envoie', 'envoyer', 'send', 'sends',
  'repond', 'repondre', 'reply', 'replies', 'respond', 'responds',
  'demande', 'demander', 'ask', 'asks', 'request', 'requests',
  'notifie', 'notifier', 'notify', 'notifies',
  'transmet', 'transmettre', 'forward', 'forwards',
  'ping', 'pings', 'ack', 'acks', 'acquitte', 'acquitter',
  'handover', 'delegue', 'deleguer', 'delegate', 'delegates',
]);

function normalizeTokens(value) {
  if (typeof value !== 'string' || value.length === 0) return [];
  const normalized = value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ').trim();
  return normalized === '' ? [] : normalized.split(' ');
}

function textAttr(attributes) {
  for (const key of ['name', 'label']) {
    const attr = attributes?.[key];
    if (attr?.kind === 'text' && typeof attr.value === 'string' && attr.value !== '') return attr.value;
  }
  return '';
}

/** A `{...}` rhombus of the Mermaid source: the author declared a decision, not a step. */
const MERMAID_RHOMBUS = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*\{\s*"[^"\n]+"\s*\}\s*$/u;
/** Zones of an architecture scene: the groupings that hold components. */
const ZONE_TYPES = new Set(['grouping', 'container']);
/** Above this many exits a workflow node paints a branch that only a decision shape may carry. */
const WORKFLOW_BRANCH_EXITS = 3;
const directSource = section => typeof section?.source === 'string' ? section.source : '';

/** The child entities of each zone, from the scene's containment relations. */
function zoneChildren(scene) {
  const entities = scene?.entities ?? {};
  const children = new Map(Object.keys(entities)
    .filter(id => ZONE_TYPES.has(entities[id]?.type))
    .map(id => [id, []]));
  for (const relation of Object.values(scene?.relations ?? {})) {
    const parent = relation?.endpoints?.find(endpoint => endpoint.role === 'parent')?.target;
    const child = relation?.endpoints?.find(endpoint => endpoint.role === 'child')?.target;
    if (parent === undefined || child === undefined || !children.has(parent) || !entities[child]) continue;
    children.get(parent).push(child);
  }
  return children;
}

/**
 * The nodes declared inside each Mermaid `subgraph`, keyed by subgraph key and label: they are
 * painted in that zone even without a containment relation.
 */
function sourceZoneMembers(source) {
  const members = new Map();
  const stack = [];
  for (const line of source.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const head = /^subgraph\s+([^\s[]+)(?:\s*\["([^"\n]+)"\])?$/u.exec(trimmed);
    if (head !== null) stack.push([head[1], head[2]]);
    else if (trimmed === 'end') stack.pop();
    else {
      const node = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s*(?:\["[^"\n]*"\]|\{"[^"\n]*"\}))?$/u.exec(trimmed);
      if (node === null || stack.length === 0) continue;
      for (const zone of stack.at(-1).filter(Boolean)) {
        if (!members.has(zone)) members.set(zone, []);
        members.get(zone).push(node[1]);
      }
    }
  }
  return members;
}

/** Relations only a real architecture declares: they carry no step-to-step sequence. */
const ARCHITECTURE_RELATIONS = new Set(['access', 'flow', 'influence']);
/** Profile of an untyped Mermaid flowchart: its plain nodes are workflow steps. */
const FLOWCHART_PROFILE = 'generic@1';
/** A member named like a step rather than like a component. */
const STEP_LABEL = /^(?:etape|step|phase|stage|tache|task)\b/u;
const ORDINAL_LABEL = /^(?:\d{1,3}|premiere?|deuxieme|seconde?|troisieme|quatrieme|cinquieme|first|second|third|fourth|fifth)$/u;

/** The bare label of an entity, without the id prefix `nameOf` adds for messages. */
const labelOf = (scene, entityId) => normalizeTokens(
  typeof scene?.entities?.[entityId]?.attributes?.name?.value === 'string'
    ? scene.entities[entityId].attributes.name.value : '').join(' ');

/** Whether a zone member is a step: an untyped flowchart node, the zone title, or a step word. */
function childIsStep(scene, zone, child) {
  const label = labelOf(scene, `entity:${child}`);
  return scene?.entities?.[`entity:${child}`]?.profile === FLOWCHART_PROFILE
    || label !== '' && (label === labelOf(scene, zone) || STEP_LABEL.test(label) || ORDINAL_LABEL.test(label));
}

/** The bare id that separates a Mermaid node key from a scene entity id. */
const bareId = id => id.replace(/^entity:/u, '');

/** The zones of the scene in chain order (two at least), or undefined when they form no chain. */
function zoneChain(scene, children) {
  const zoneOf = new Map([...children].flatMap(([zone, list]) => list.map(child => [child, zone])));
  const successors = new Map([...children.keys()].map(zone => [zone, new Set()]));
  const incoming = new Map([...children.keys()].map(zone => [zone, 0]));
  for (const relation of Object.values(scene?.relations ?? {})) {
    const source = relation?.endpoints?.find(endpoint => endpoint.role === 'source')?.target;
    const target = relation?.endpoints?.find(endpoint => endpoint.role === 'target')?.target;
    const from = zoneOf.get(source), to = zoneOf.get(target);
    // Containment carries parent/child roles, so only the direct links chain zones together.
    if (from !== undefined && to !== undefined && from !== to) successors.get(from).add(to);
  }
  if ([...successors.values()].some(list => list.size > 1)) return undefined;
  for (const [zone, targets] of successors) for (const target of targets) incoming.set(target, incoming.get(target) + 1);
  const ordered = [];
  const pending = new Map(incoming);
  for (const queue = [...incoming].filter(([, count]) => count === 0).map(([zone]) => zone); queue.length > 0;) {
    const zone = queue.shift();
    ordered.push(zone);
    for (const target of successors.get(zone)) {
      pending.set(target, pending.get(target) - 1);
      if (pending.get(target) === 0) queue.push(target);
    }
  }
  // A cycle or a second tail leaves zones out of the order, so only a pure chain is returned.
  return ordered.length === successors.size && ordered.length >= 2 ? ordered : undefined;
}

/**
 * Blocking: architecture cards that are really a workflow. Topology alone cannot decide (a layered
 * architecture with one component per zone is a chain by construction), so the intent must come from
 * the scene: chained zones each painted with one member and nothing outside them, every member a
 * step, no access/flow/influence link, and a workflow family (process@1, or a declared flowchart).
 */
export function checkArchitectureChain(section) {
  const sectionId = section?.id ?? '';
  const scene = section?.scene;
  const profiles = Array.isArray(scene?.profileRefs) ? scene.profileRefs : [];
  const children = zoneChildren(scene);
  const source = directSource(section);
  const members = sourceZoneMembers(source);
  const ordered = zoneChain(scene, children);
  if (ordered === undefined) return;
  // Painted members of each zone: its contained children plus the nodes its subgraph declares.
  const painted = ordered.map(zone => [...new Set([...children.get(zone) ?? [],
    ...members.get(bareId(zone)) ?? [], ...members.get(labelOf(scene, zone)) ?? []].map(bareId))]);
  const chained = new Set(painted.flat());
  const held = new Set([...children.keys(), ...[...children.values()].flat()]);
  const entities = scene?.entities ?? {};
  if (Object.keys(entities).some(id => !ZONE_TYPES.has(entities[id]?.type) && !held.has(id) && !chained.has(bareId(id)))) return;
  const workflowFamily = profiles.length === 1 && profiles[0] === 'process@1'
    || profiles.every(profile => profile === FLOWCHART_PROFILE || R7_CARD_PROFILES.has(profile))
      && members.size > 0 && /^\s*flowchart /u.test(source);
  if (!workflowFamily) return;
  if (!painted.every((list, index) => list.every(child => childIsStep(scene, ordered[index], child)))) return;
  if (Object.values(scene.relations ?? {}).some(relation => ARCHITECTURE_RELATIONS.has(relation?.type))) return;
  const labels = ordered.map(zone => nameOf(scene, zone));
  throw new FocusDiagramGateError(sectionId, 'linear_chain_as_architecture_cards',
    `Diagram "${sectionId}": ${labels.length} chained zones holding one step each (${labels.join(' -> ')}) are drawn as ` +
    'architecture cards, one card per step (« ÉTAPE » kicker for a Mermaid flowchart, « Composant » for a scene). ' +
    'This is a workflow drawn with the architecture renderer: author it as a workflow diagram, or give each zone a ' +
    'named component.',
    [{ code: 'linear_chain_as_architecture_cards', message: `${labels.length} single-child zones in a chain: ${labels.join(' -> ')}` }]);
}

/**
 * Non-blocking: a workflow node (`process@1`) with three or more exits that is not declared as a
 * decision shape. The DS already paints a `kind: decision` step as a rhombus; the author only has to
 * declare it (`{...}` in Mermaid, `kind: decision` in an embedded scene).
 */
export function checkWorkflowBranches(section) {
  const sectionId = section?.id ?? '';
  const scene = section?.scene;
  const profiles = Array.isArray(scene?.profileRefs) ? scene.profileRefs : [];
  if (profiles.length !== 1 || profiles[0] !== 'process@1') return [];
  const rhombus = new Set();
  for (const line of directSource(section).split(/\r?\n/u)) {
    const match = MERMAID_RHOMBUS.exec(line);
    if (match !== null) rhombus.add(`entity:${match[1]}`);
  }
  const exits = new Map();
  for (const relation of Object.values(scene.relations ?? {})) {
    const source = relation?.endpoints?.find(endpoint => endpoint.role === 'source')?.target;
    const target = relation?.endpoints?.find(endpoint => endpoint.role === 'target')?.target;
    if (!source || !target) continue;
    if (!exits.has(source)) exits.set(source, new Set());
    exits.get(source).add(target);
  }
  const warnings = [];
  for (const [entityId, targets] of exits) {
    const entity = scene.entities?.[entityId];
    if (entity === undefined || entity.type === 'lane' || targets.size < WORKFLOW_BRANCH_EXITS) continue;
    const kind = entity.attributes?.kind?.kind === 'enum' ? entity.attributes.kind.value : undefined;
    if (kind === 'decision' || rhombus.has(entityId)) continue;
    warnings.push(`workflow_branch_not_decision: Diagram "${sectionId}": workflow node ${nameOf(scene, entityId)} has ${targets.size} outgoing edges ` +
      'but is not declared as a decision shape; declare it as a rhombus ({...} in Mermaid, kind: decision in the scene) or use a task for a single exit.');
  }
  return warnings;
}

/**
 * Refuse a `process@1` workflow whose steps/edges represent actor-to-actor
 * exchanges rather than a sequence of steps (must use `sequence@1`).
 */
export function checkProcessActorFlow(sectionId, scene) {
  const profiles = Array.isArray(scene?.profileRefs) ? scene.profileRefs : [];
  if (profiles.length !== 1 || profiles[0] !== 'process@1') return;
  const steps = Object.values(scene.entities ?? {}).filter(entity => entity && entity.type !== 'lane');
  const relations = Object.values(scene.relations ?? {}).filter(Boolean);
  if (steps.length < 2) return;
  const actorSteps = new Set();
  for (const step of steps) {
    if (normalizeTokens(textAttr(step.attributes)).some(token => WORKFLOW_ACTOR_TERMS.has(token))) {
      actorSteps.add(step.id);
    }
  }
  const majorityActors = actorSteps.size * 2 > steps.length;
  const edges = new Map();
  let actorExchangeEdge = false;
  for (const rel of relations) {
    const source = rel.endpoints?.find(ep => ep.role === 'source')?.target;
    const target = rel.endpoints?.find(ep => ep.role === 'target')?.target;
    if (!source || !target) continue;
    const hasVerb = normalizeTokens(textAttr(rel.attributes)).some(token => WORKFLOW_EXCHANGE_VERBS.has(token));
    if ((actorSteps.has(source) && actorSteps.has(target)) || (hasVerb && (actorSteps.has(source) || actorSteps.has(target)))) {
      actorExchangeEdge = true;
    }
    edges.set(`${source}->${target}`, hasVerb);
  }
  let roundTripExchange = false;
  for (const [key, hasVerb] of edges) {
    const [source, target] = key.split('->');
    const reverseKey = `${target}->${source}`;
    if (source !== target && edges.has(reverseKey)) {
      if (hasVerb || edges.get(reverseKey) || actorSteps.has(source) || actorSteps.has(target)) {
        roundTripExchange = true;
        break;
      }
    }
  }
  if (!majorityActors && !actorExchangeEdge && !roundTripExchange) return;
  const reason = majorityActors
    ? `${actorSteps.size}/${steps.length} nodes are actors`
    : 'relations describe actor-to-actor exchanges';
  throw new FocusDiagramGateError(sectionId, 'diagram-process-actor-flow',
    `Diagram "${sectionId}": Workflow (process@1) describes actor-to-actor exchanges (${reason}); use sequence@1 instead.`,
    [{ code: 'diagram-process-actor-flow', message: `process@1 actor-to-actor flow (${reason})` }]);
}

/**
 * Refuse any geometry diagnostic returned by DS `diagramGeometryDiagnostics`
 * with a typed error naming the figure and the narrow width (412 px check).
 */
export function checkDiagramGeometry(sectionId, diagnostics, narrowWidth) {
  const list = Array.isArray(diagnostics) ? diagnostics.filter(Boolean) : [];
  if (list.length === 0) return;
  const codes = [...new Set(list.map(item => item.code).filter(Boolean))].join(', ');
  const details = list.map(item => item.message ?? item.code).join('; ');
  const widthLabel = typeof narrowWidth === 'number' && Number.isFinite(narrowWidth)
    ? `${Math.round(narrowWidth)} px`
    : 'narrow';
  throw new FocusDiagramGateError(sectionId, 'diagram-geometry-overflow',
    `Diagram "${sectionId}": narrow view (${widthLabel}, ${OWNER_NARROW_CHECK_WIDTH} px check) fails geometry guard (${codes}): ${details}. Fix zone/card layout and rebuild.`,
    list);
}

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
      `${identical ? ', identical to the wide view' : ''} (limit ${NARROW_MAX_WIDTH} px, phone ${PHONE_MAX_WIDTH} px, ${OWNER_NARROW_CHECK_WIDTH} px check): unreadable on a phone. ` +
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
export function explainDiagramError(section, error, narrowWidth) {
  if (error instanceof FocusDiagramGateError) return error;
  const diagnostics = Array.isArray(error?.diagnostics) ? error.diagnostics : [];
  const geometry = diagnostics.filter(item => GEOMETRY_DIAGNOSTIC_CODES.has(item?.code));
  if (geometry.length > 0) {
    try {
      checkDiagramGeometry(section.id, geometry, narrowWidth);
    } catch (gateError) {
      return gateError;
    }
  }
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
