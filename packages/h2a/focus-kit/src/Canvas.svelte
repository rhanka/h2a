<script>
  // Static DS drawings built by renderDossierDiagramSvg at build time: no layout engine in the page.
  let { section, drawing } = $props();
  const cap = width => `max-inline-size:${Math.ceil(width)}px`;
</script>

<figure class="focus-diagram" data-focus-diagram={section.id}>
  <figcaption>{section.alt}</figcaption>
  {#if !drawing}
    <p role="alert">Diagramme absent du fichier : reconstruisez le dossier avec h2a focus build.</p>
  {:else}
    {#if drawing.wide.foldedSvg || drawing.narrow.foldedSvg}
      <details class="focus-diagram-fold">
        <summary>Replier les conteneurs</summary>
        <div class="focus-diagram-view focus-diagram-narrow" data-diagram-state="folded" style={cap(drawing.narrow.foldedWidth ?? drawing.narrow.width)}>{@html drawing.narrow.foldedSvg ?? drawing.narrow.expandedSvg}</div>
        <div class="focus-diagram-view focus-diagram-wide" data-diagram-state="folded" style={cap(drawing.wide.foldedWidth ?? drawing.wide.width)}>{@html drawing.wide.foldedSvg ?? drawing.wide.expandedSvg}</div>
      </details>
    {/if}
    <div class="focus-diagram-expanded">
      <div class="focus-diagram-view focus-diagram-narrow" data-diagram-state="expanded" style={cap(drawing.narrow.width)}>{@html drawing.narrow.expandedSvg}</div>
      <div class="focus-diagram-view focus-diagram-wide" data-diagram-state="expanded" style={cap(drawing.wide.width)}>{@html drawing.wide.expandedSvg}</div>
    </div>
  {/if}
</figure>
