<script setup vapor>
// Static DS drawings built by renderDossierDiagramSvg at build time: no layout engine in the page.
defineProps({ section: Object, drawing: Object, figures: { type: Array, default: () => [] } });
const cap = width => `max-inline-size:${Math.ceil(width)}px`;
</script>

<template>
  <figure class="focus-diagram" :data-focus-diagram="section.id">
    <figcaption>{{ section.alt }}</figcaption>
    <figure v-for="figure in figures" :key="figure.sourceId" class="focus-diagram-figure" :data-focus-figure="figure.sourceId">
      <img class="focus-diagram-figure-img" :src="figure.src" :alt="figure.alt" :width="figure.width" :height="figure.height" loading="lazy" decoding="async">
      <figcaption>{{ figure.caption }}</figcaption>
    </figure>
    <p v-if="!drawing" role="alert">Diagramme absent du fichier : reconstruisez le dossier avec h2a focus build.</p>
    <template v-else>
      <details v-if="drawing.wide.foldedSvg || drawing.narrow.foldedSvg" class="focus-diagram-fold">
        <summary>Replier les conteneurs</summary>
        <div class="focus-diagram-view focus-diagram-narrow" data-diagram-state="folded" :style="cap(drawing.narrow.foldedWidth ?? drawing.narrow.width)" v-html="drawing.narrow.foldedSvg ?? drawing.narrow.expandedSvg"></div>
        <div class="focus-diagram-view focus-diagram-wide" data-diagram-state="folded" :style="cap(drawing.wide.foldedWidth ?? drawing.wide.width)" v-html="drawing.wide.foldedSvg ?? drawing.wide.expandedSvg"></div>
      </details>
      <div class="focus-diagram-expanded">
        <div class="focus-diagram-view focus-diagram-narrow" data-diagram-state="expanded" :style="cap(drawing.narrow.width)" v-html="drawing.narrow.expandedSvg"></div>
        <div class="focus-diagram-view focus-diagram-wide" data-diagram-state="expanded" :style="cap(drawing.wide.width)" v-html="drawing.wide.expandedSvg"></div>
      </div>
    </template>
  </figure>
</template>
