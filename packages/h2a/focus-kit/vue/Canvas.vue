<script setup vapor>
import { onMounted, onUnmounted, ref } from 'vue';
import { mountDiagram } from '../src/mount-diagram.js';
const props = defineProps({ dossier: Object, section: Object, refusal: String });
const host = ref(null);
let cleanup;
onMounted(() => { cleanup = mountDiagram(host.value, props.dossier, props.section, props.refusal); });
onUnmounted(() => cleanup?.());
</script>

<template><div ref="host" :data-focus-diagram="section.id"></div></template>
