<script>
  import { parseProse } from '../../../focus/src/render/prose.ts';
  import InlineProse from './InlineProse.svelte';
  let { markdown } = $props();
  const blocks = $derived(parseProse(markdown ?? ''));
</script>

{#each blocks as block}
  {#if block.kind === 'heading'}
    <svelte:element this={'h' + block.level}><InlineProse text={block.text} /></svelte:element>
  {:else if block.kind === 'paragraph'}
    <p class="prose"><InlineProse text={block.text} /></p>
  {:else if block.kind === 'list'}
    <svelte:element this={block.ordered ? 'ol' : 'ul'} start={block.ordered && block.start !== 1 ? block.start : undefined}>
      {#each block.items as item}
        <li>{#if item.length === 1}<InlineProse text={item[0]} />
          {:else}{#each item as paragraph}<p><InlineProse text={paragraph} /></p>{/each}{/if}</li>
      {/each}
    </svelte:element>
  {:else}
    <div class="evidence-table"><table><thead><tr>{#each block.columns as cell}<th>{cell}</th>{/each}</tr></thead>
      <tbody>{#each block.rows as row}<tr>{#each row as cell}<td>{cell}</td>{/each}</tr>{/each}</tbody>
    </table></div>
  {/if}
{/each}
