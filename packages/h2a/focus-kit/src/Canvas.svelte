<script>
  // Mount every diagram through DS 0.25.0's public dossier-mount export (live folding, zoom,
  // fit, view-all, fullscreen, relation arrows). h2a never re-layouts or stacks DS diagrams.
  import { mountDossier } from '@sentropic/design-system-elements/dossier-mount';
  import { diagramDossier } from './diagram-dossier.js';
  // DS-1 integration point: wire the DS phone layout command (DS branch feat/focus-mount-phone)
  // here once published. Undefined until DS-1 exists (preserves tree-shaking of unused DS options).
  const DS_PHONE_LAYOUT_OPTIONS = undefined;
  let { dossier, section, drawing, figures = [] } = $props();
  let mountHost = $state(null);
  let mountError = $state('');

  $effect(() => {
    if (!mountHost || !dossier || !section) return;
    mountError = '';
    let instance;
    try {
      instance = mountDossier(mountHost, DS_PHONE_LAYOUT_OPTIONS);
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
    {#if mountError}
      <p role="alert">Échec du montage interactif : {mountError}</p>
    {/if}
    <div class="focus-diagram-mount" data-st-theme="sent-tech" hidden={Boolean(mountError)} bind:this={mountHost}></div>
  {/if}
</figure>
