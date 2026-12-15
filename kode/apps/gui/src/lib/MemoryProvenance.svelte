<script lang="ts">
  import type { MemoryProvenance } from './ipc'
  import { t } from './i18n'

  let { item }: { item: MemoryProvenance } = $props()
</script>

{#if item.evidence?.length || item.applies_to?.length || item.contributors?.length || item.ttl_days}
  <dl>
    {#if item.evidence?.length}
      <dt>{t('memory.history.evidence')}</dt>
      <dd>{#each item.evidence as source}<div>{source}</div>{/each}</dd>
    {/if}
    {#if item.applies_to?.length}
      <dt>{t('memory.history.paths')}</dt>
      <dd>{item.applies_to.join(' · ')}</dd>
    {/if}
    {#if item.contributors?.length}
      <dt>{t('memory.history.contributors')}</dt>
      <dd>{item.contributors.join(' · ')}</dd>
    {/if}
    {#if item.ttl_days}
      <dt>{t('memory.history.validity')}</dt>
      <dd>{t('memory.history.days', { n: item.ttl_days })}</dd>
    {/if}
  </dl>
{/if}

<style>
  dl {
    display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 12px;
    margin: 0; font-size: var(--fs-sm); line-height: 1.5;
  }
  dt { color: var(--fg-tertiary); }
  dd { margin: 0; overflow-wrap: anywhere; color: var(--fg-secondary); }
</style>
