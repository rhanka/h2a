<script setup vapor>
import Prose from './Prose.vue';
import InlineProse from './InlineProse.vue';
import { computed, nextTick, reactive, ref } from 'vue';
import SourceViewer from './SourceViewer.vue';
import Citation from './Citation.vue';
import { citationCallers } from './citation-callers.js';
import { evidenceVolume, bibliography } from '../../../focus/src/render/evidence.ts';
import { evidenceThumbnails } from '../../../focus/src/render/evidence-thumbs.ts';
import { decodeEvidence } from '../../../focus/src/validation/evidence-bytes.ts';
const props = defineProps({ dossier: { type: Object, required: true }, mode: { type: String, default: 'decision' }, target: { type: String, default: 'document' } });
const active = ref(null), locator = ref(null), visit = ref(0), expanded = reactive(new Set());
let opener, scroll;
const volume = computed(() => evidenceVolume(props.dossier));
const entries = computed(() => bibliography(props.dossier));
const thumbs = computed(() => props.mode === 'report' ? evidenceThumbnails(props.dossier) : new Map());
function download(event, source) {
  event.preventDefault();
  const url = URL.createObjectURL(new Blob([decodeEvidence(source.data)], { type: 'application/octet-stream' }));
  const link = document.createElement('a'); link.href = url; link.download = `evidence-${source.id.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function returnToCitation(anchorId) {
  const caller = citationCallers.get(anchorId) ?? document.querySelector(`a.citation-link[href="#${anchorId}"]`);
  caller?.focus(); caller?.scrollIntoView({ block: 'nearest' });
}
function openCitation(id) {
  const citation = props.dossier.citations.find(c => c.id === id);
  openSource(citation.sourceId, citation.locator);
}
function openSource(id, range = null) {
  opener = document.activeElement; scroll = window.scrollY;
  locator.value = range; active.value = props.dossier.sources.find(s => s.id === id); visit.value++;
}
async function back() { active.value = null; locator.value = null; await nextTick(); opener?.focus({ preventScroll: true }); window.scrollTo(0, scroll); }
function referenceTarget(ref) {
  if (ref === props.dossier.ref) return { id: null, label: 'dossier' };
  for (const section of props.dossier.sections) {
    const option = section.kind === 'optionSet' && section.options.find(o => o.id === ref || o.targetRef === ref);
    if (option) return { id: option.id, label: option.label };
    if (section.id === ref || section.targetRef === ref) return { id: section.id,
      label: section.question ?? section.title ?? section.alt ?? (section.kind === 'outcome' ? 'Conclusion' : section.kind === 'amendmentTrace' ? 'Historique' : 'Contexte') };
  }
}
function returnTo(ref) {
  const target = referenceTarget(ref), element = target?.id === null ? document.querySelector('main')
    : [...document.querySelectorAll('main .dossier-section, main .option-card')].find(el => el.id === target?.id);
  if (!element) throw new Error('Unresolved annex back reference');
  if (!element.matches('button, a, input')) element.tabIndex = -1;
  element.focus(); element.scrollIntoView({ block: 'start' });
}
defineExpose({ openCitation });
</script>
<template>
  <section aria-label="Pièces justificatives" class="evidence-index">
    <h2>Pièces justificatives</h2>
    <p>{{ volume.sources }} sources · {{ volume.bytes }} octets · consultation estimée : {{ volume.consultationMinutes }} minute(s), à six octets par mot, hors budget {{ dossier.kind === 'report' ? 'de lecture principal' : 'de décision' }}.</p>
    <section aria-label="Sources" class="bibliography">
      <h3>Sources</h3>
      <ol><li v-for="entry in entries" :id="entry.anchorId" :data-anchor-id="entry.citation.id" :key="entry.anchorId" tabindex="-1">
        {{ entry.citation.label }} · {{ entry.source.title }} · <button class="source-location" @click="openSource(entry.source.id, entry.citation.locator)">{{ entry.location }}</button> ·
        <a v-if="props.target === 'artifact'" :href="`data:application/octet-stream;base64,${entry.source.data}`" target="_blank" rel="noopener">Ouvrir dans un nouvel onglet</a><a v-else :href="`#${entry.anchorId}`" @click="download($event, entry.source)">Télécharger</a> ·
        <button class="citation-return" @click="returnToCitation(entry.anchorId)">Retour au texte</button>
      </li></ol>
    </section>
    <SourceViewer v-if="active" :key="active.id" :source="active" :locator="locator" :visit="visit" :target="props.target" @back="back" />
    <details open><summary>Catalogue des sources</summary><ul><li v-for="source in dossier.sources" :key="source.id" :data-anchor-id="source.id"><button @click="openSource(source.id)">Consulter {{ source.title }}</button> · {{ source.size }} octets</li></ul></details>
    <article v-for="group in dossier.evidenceGroups" :key="group.id" :data-anchor-id="group.id"><Prose :markdown="group.summary" />
      <Citation v-for="id in group.citationRefs" :key="id" :dossier="dossier" :id="id" />
      <div v-if="thumbs.get(group.id)" class="evidence-thumbs"><figure v-for="thumb in thumbs.get(group.id)" :key="thumb.sourceId">
        <img :src="thumb.src" :alt="thumb.alt" :width="thumb.width" :height="thumb.height" loading="lazy" decoding="async"><figcaption>{{ thumb.caption }}</figcaption></figure></div>
      <button v-for="id in group.sourceRefs" :key="id" @click="openSource(id)">Source : {{ dossier.sources.find(s => s.id === id).title }}</button>
    </article>
    <details v-for="annex in dossier.annexes" :key="annex.id" :data-anchor-id="annex.id" @toggle="e => e.currentTarget.open ? expanded.add(annex.id) : expanded.delete(annex.id)">
      <summary><span>{{ annex.title }}</span> — <InlineProse :text="annex.summary" /></summary>
      <template v-if="expanded.has(annex.id)">
        <template v-for="(block, index) in annex.blocks" :key="index">
          <Prose v-if="block.kind === 'text'" :markdown="block.text" />
          <pre v-else-if="block.kind === 'code'"><code>{{ block.text }}</code></pre>
          <div v-else-if="block.kind === 'table'" class="evidence-table"><table><thead><tr><th v-for="(column, columnIndex) in block.columns" :key="columnIndex">{{ column }}</th></tr></thead><tbody><tr v-for="(row, rowIndex) in block.rows" :key="rowIndex"><td v-for="(cell, cellIndex) in row" :key="cellIndex">{{ cell }}</td></tr></tbody></table></div>
          <template v-else-if="block.kind === 'references'"><Citation v-for="id in block.citationRefs" :key="id" :dossier="dossier" :id="id" /></template>
        </template>
        <button v-for="id in annex.backRefs" :key="id" @click="returnTo(id)">Retour : {{ referenceTarget(id).label }}</button>
      </template>
    </details>
  </section>
</template>
<style scoped>
.evidence-thumbs { display: flex; flex-wrap: wrap; gap: var(--space-2, 0.5rem); margin: 0.5rem 0; }
.evidence-thumbs figure { flex: 1 1 150px; max-width: 360px; margin: 0; min-width: 0; }
.evidence-thumbs img { display: block; width: auto; height: auto; max-width: 100%; max-height: 240px; }
.evidence-thumbs figcaption { font-size: 0.85em; overflow-wrap: anywhere; }
</style>
