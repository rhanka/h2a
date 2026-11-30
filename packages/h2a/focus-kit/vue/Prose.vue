<script setup vapor>
import { computed } from 'vue';
import { parseProse } from '../../../focus/src/render/prose.ts';
import InlineProse from './InlineProse.vue';
const props = defineProps({ markdown: { type: String, default: '' } });
const blocks = computed(() => parseProse(props.markdown));
</script>

<template>
  <template v-for="(block, i) in blocks" :key="i">
    <component v-if="block.kind === 'heading'" :is="'h' + block.level"><InlineProse :text="block.text" /></component>
    <p v-else-if="block.kind === 'paragraph'" class="prose"><InlineProse :text="block.text" /></p>
    <component v-else-if="block.kind === 'list'" :is="block.ordered ? 'ol' : 'ul'" :start="block.ordered && block.start !== 1 ? block.start : undefined">
      <li v-for="(item, j) in block.items" :key="j">
        <InlineProse v-if="item.length === 1" :text="item[0]" />
        <template v-else><p v-for="(paragraph, k) in item" :key="k"><InlineProse :text="paragraph" /></p></template>
      </li>
    </component>
    <div v-else class="evidence-table"><table>
      <thead><tr><th v-for="(cell, j) in block.columns" :key="j">{{ cell }}</th></tr></thead>
      <tbody><tr v-for="(row, j) in block.rows" :key="j"><td v-for="(cell, k) in row" :key="k">{{ cell }}</td></tr></tbody>
    </table></div>
  </template>
</template>
