<script>
  import { inlineParts } from '../../../focus/src/render/prose.ts';
  import { withoutTakeawayMarker } from './takeaway.js';
  let { text, links = true } = $props();
</script>

{#each inlineParts(withoutTakeawayMarker(text)) as part}{#if part.kind === 'strong'}<strong>{part.text}</strong>{:else if part.kind === 'code'}<code>{part.text}</code>{:else if part.kind === 'image'}<img src={part.href} alt={part.text}>{:else if part.kind === 'link' && links}<a href={part.href}>{part.text}</a>{:else}{part.text}{/if}{/each}
