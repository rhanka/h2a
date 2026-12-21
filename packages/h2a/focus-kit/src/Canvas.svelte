<script>
  // Mount every diagram through DS's public dossier-mount export (DS-1 feat/focus-mount-phone @ 67a9caa18:
  // live zone & card folding, zoom, fit, view-all, fullscreen, on-route labels, and built-in Portrait 9:16
  // compactPortrait toggle). h2a never re-layouts or stacks DS diagrams.
  import { mountDossier } from '@sentropic/design-system-elements/dossier-mount';
  import { diagramDossier } from './diagram-dossier.js';
  // DS-1 enables Portrait 9:16 (auto-on at <= 480 px with toolbar toggle), foldableCards, and onRouteLabels
  // inside dossier-mount directly; keep undefined so Rollup tree-shakes the unused review layer.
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
