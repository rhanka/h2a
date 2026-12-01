<script>
  import { onMount } from 'svelte';
  import { mountDiagram } from './mount-diagram.js';
  let { dossier, section, refusal } = $props();
  let host;
  onMount(() => mountDiagram(host, dossier, section, refusal));
</script>

<div bind:this={host} data-focus-diagram={section.id}></div>
