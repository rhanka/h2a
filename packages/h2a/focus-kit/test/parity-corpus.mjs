import { readFileSync } from 'node:fs';

/** fnv1a64, the content hash the DS expects on a `sentropic:*` presentation extension. */
const fnv1a64 = (content) => {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(content)) hash = ((hash ^ BigInt(byte)) * prime) & mask;
  return `fnv1a64:${hash.toString(16).padStart(16, '0')}`;
};

/** A fictitious four-zone architecture: no real component of any product appears here. */
const zones = [
  { id: 'semis', name: 'Semis', subtitle: 'Préparation des lots', icon: 'api', body: 'Prépare' },
  { id: 'arrosage', name: 'Arrosage', subtitle: 'Distribution en continu', icon: 'db', body: 'Alimente' },
  { id: 'recolte', name: 'Récolte', subtitle: 'Collecte des mesures', icon: 'web', body: 'Collecte' },
  { id: 'journal', name: 'Journal', subtitle: 'Traçabilité des cycles', icon: 'identity', body: 'Trace' },
];

const extension = (namespace, source) => ({
  namespace, schemaVersion: '2', scope: { kind: 'document' }, validation: 'validated', contentHash: fnv1a64(source), source,
});

/**
 * The archi@2 profile the DS draws with r7 component cards.
 *
 * The corpus used to declare `archimate@2`, which the R6 architecture intent forbids
 * (`architecture-components` allows archi@2 and generic@2 only) and which the DS itself
 * no longer registers: the committed fixtures, regenerated from this file, could never
 * come back out of a generator that still spoke archimate.
 */
const ARCHI_PROFILE = 'archi@2';

/**
 * The mandatory R6 declaration of the parity component diagram.
 *
 * Every Focus diagram section carries `sentropic:diagram-intent@1`, so the corpus
 * routes its garden architecture as component boxes rather than leaving the figure
 * untyped (which is how a process used to escape every diagram-type check).
 */
const intentSource = JSON.stringify({ contract: 'engram-diagram-intents-1',
  justification: "Composants et zones du jardin qui illustrent l'écosystème présenté par le dossier.",
  purpose: 'architecture-components' });
const intentExtension = () => ({
  namespace: 'sentropic:diagram-intent', schemaVersion: '1', scope: { kind: 'document' }, validation: 'validated',
  contentHash: fnv1a64(intentSource), source: intentSource,
});

/**
 * The architecture scene of the parity corpus, embedded in each prepared dossier.
 *
 * The corpus used to draw the real `ecosystem:overview` catalog, which describes
 * actual product components and lowers to `generic@1` — not an architecture
 * profile. It is a component diagram of a garden, so no product leaks into a
 * public fixture and the dossier satisfies the architecture rule.
 */
export const parityArchitectureScene = () => {
  const entities = {}, relations = {};
  for (const zone of zones) {
    const [group, component] = [`entity:${zone.id}`, `entity:${zone.id}-service`];
    entities[group] = { id: group, profile: ARCHI_PROFILE, type: 'grouping',
      attributes: { name: { kind: 'text', value: zone.name }, aspect: { kind: 'enum', value: 'composite' } } };
    entities[component] = { id: component, profile: ARCHI_PROFILE, type: 'application-component',
      attributes: { name: { kind: 'text', value: zone.name }, layer: { kind: 'enum', value: 'application' },
        aspect: { kind: 'enum', value: 'active' } } };
    relations[`relation:${zone.id}`] = { id: `relation:${zone.id}`, profile: ARCHI_PROFILE, type: 'groupingContainment',
      endpoints: [{ role: 'parent', target: group }, { role: 'child', target: component }], attributes: {} };
  }
  const presentation = JSON.stringify({ anatomy: 'v2', entities: Object.fromEntries(zones.flatMap(zone => [
    [`entity:${zone.id}`, { text: { kicker: 'Zone', title: zone.name, subtitle: zone.subtitle } }],
    [`entity:${zone.id}-service`, { anatomy: 'v2', icon: zone.icon, text: { kicker: 'Composant', body: zone.body } }],
  ])) });
  const hints = JSON.stringify({ vocabulary: 'ds-layout-hints@2', mode: 'stage-columns', grids: { root: {
    stage_columns: zones.map(zone => zone.id),
    transverse_bands: [{ id: 'cycle', items: zones.map(zone => `entity:${zone.id}`) }],
    cells: Object.fromEntries(zones.map(zone => [`entity:${zone.id}`, { column: zone.id }])) } } });
  return {
    documentId: 'document:garden', schemaVersion: { major: 1, minor: 1 }, revision: 0,
    profileRefs: [ARCHI_PROFILE], typeDefinitions: {}, entities, relations, ports: {}, resources: {},
    extensions: [extension('sentropic:diagram-presentation', presentation), extension('sentropic:ds-layout-hints', hints), intentExtension()],
  };
};

/** Replace the document's architecture reference with the corpus scene. */
const withParityArchitecture = (document) => {
  const diagram = document.sections.find(section => section.kind === 'diagram');
  Object.assign(diagram, {
    scene: parityArchitectureScene(),
    source: 'The embedded scene is authoritative.',
    alt: 'Les quatre zones du jardin se répondent en colonnes.',
  });
  return document;
};

// Synthetic public examples only. Never capture a user's dossier in this corpus.
export function parityCorpus() {
  const decision = withParityArchitecture(JSON.parse(readFileSync(new URL('../dossier.template.json', import.meta.url))));
  decision.ref = 'example:portable-decision';
  decision.provenance.source = 'example:parity';
  const report = structuredClone(decision);
  report.title = 'Rapport de présentation';
  const question = report.sections.find(s => s.kind === 'question');
  question.state = 'validated';
  question.answer = 'Le fichier portable est retenu pour la lecture hors connexion.';
  report.sections.push({ kind: 'outcome', id: 'conclusion', targetRef: 'conclusion',
    modality: 'decision', questionId: question.id, statement: 'Le fichier portable permet de transmettre le dossier complet.' });
  report.amendmentTrace = [{ at: '2026-11-13T00:00:00Z', author: 'Présentation', summary: 'Le choix retenu est ajouté au rapport.' }];
  const evidence = withParityArchitecture(JSON.parse(readFileSync(new URL('../dossier.evidence.template.json', import.meta.url))));
  return { decision, report, evidence };
}
