<script setup vapor>
import { inlineParts } from '../../../focus/src/render/prose.ts';
import { withoutTakeawayMarker } from '../src/takeaway.js';
defineProps({ links: { type: Boolean, default: true }, text: { type: String, required: true } });
</script>

<template><template v-for="(part, i) in inlineParts(withoutTakeawayMarker(text))" :key="i"><strong v-if="part.kind === 'strong'">{{ part.text }}</strong><code v-else-if="part.kind === 'code'">{{ part.text }}</code><img v-else-if="part.kind === 'image'" :src="part.href" :alt="part.text"><a v-else-if="part.kind === 'link' && links" :href="part.href">{{ part.text }}</a><template v-else>{{ part.text }}</template></template></template>
