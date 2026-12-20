<script>
  // Mount every diagram through DS 0.25.0's public dossier-mount export (live folding, zoom,
  // fit, view-all, fullscreen, relation arrows), with a selectable Portrait 9:16 toggle backed
  // by the DS build-time narrow drawing.
  import { mountDossier } from '@sentropic/design-system-elements/dossier-mount';
  import { diagramDossier } from './diagram-dossier.js';
  let { dossier, section, drawing, figures = [] } = $props();
  let mountHost = $state(null);
  let mountError = $state('');
  let portrait = $state(false);
  const cap = width => `max-inline-size:${Math.ceil(width)}px`;

  $effect(() => {
    if (!mountHost || !dossier || !section) return;
    mountError = '';
    let instance;
    try {
      instance = mountDossier(mountHost);
      instance.render(diagramDossier(dossier, section));
      for (const node of mountHost.querySelectorAll('.st-dossier__header, .st-dossier__traceFooter, .st-dossier__provenance, .st-dossier__diagram > figcaption')) {
        node.remove();
      }
    } catch (error) {
      mountError = error instanceof Error ? error.message : String(error);
    }
    return () => { instance?.destroy(); };
  });
</script>

<figure class="focus-diagram" data-focus-diagram={section.id}>
  <figcaption>{section.alt}</figcaption>
  {#each figures as figure (figure.sourceId)}
    <figure class="focus-diagram-figure" data-focus-figure={figure.sourceId}>
      <img class="focus-diagram-figure-img" src={figure.src} alt={figure.alt} width={figure.width} height={figure.height} loading="lazy" decoding="async" />
      <figcaption>{figure.caption}</figcaption>
    </figure>
  {/each}
  {#if !drawing && !dossier}
    <p role="alert">Diagramme absent du fichier : reconstruisez le dossier avec h2a focus build.</p>
  {:else}
    {#if drawing?.narrow}
      <div class="focus-diagram-toolbar" role="group" aria-label="Mode d’affichage du diagramme">
        <button type="button" class="focus-diagram-mode-btn" data-focus-portrait-toggle
          aria-pressed={portrait} onclick={() => portrait = !portrait}>
          Portrait 9:16
        </button>
      </div>
    {/if}
    {#if mountError}
      <p role="alert">Échec du montage interactif : {mountError}</p>
    {/if}
    <div class="focus-diagram-mount" data-st-theme="sent-tech" hidden={portrait || Boolean(mountError)} bind:this={mountHost}></div>
    {#if drawing?.narrow}
      <div class="focus-diagram-portrait" hidden={!portrait && !mountError}>
        {#if drawing.narrow.foldedSvg}
          <details class="focus-diagram-fold">
            <summary>Replier les conteneurs</summary>
            <div class="focus-diagram-view focus-diagram-narrow" data-diagram-state="folded" style={cap(drawing.narrow.foldedWidth ?? drawing.narrow.width)}>{@html drawing.narrow.foldedSvg}</div>
          </details>
        {/if}
        <div class="focus-diagram-expanded">
          <div class="focus-diagram-view focus-diagram-narrow" data-diagram-state="expanded" style={cap(drawing.narrow.width)}>{@html drawing.narrow.expandedSvg}</div>
        </div>
      </div>
    {/if}
  {/if}
</figure>
