<script lang="ts">
  import Icon from './Icon.svelte'
  import { workspaceFiles } from './ipc'
  import { currentLocale, t } from './i18n'

  const FOLD_LINES = 24
  let { text, label = '' }: { text: string; label?: string } = $props()
  let tr = $derived.by(() => {
    void $currentLocale
    return t
  })
  let all = $state(false)
  let lines = $derived(text.split('\n'))
  let long = $derived(lines.length > FOLD_LINES)
  let shown = $derived(long && !all ? lines.slice(0, FOLD_LINES).join('\n') : text)
</script>

<div class="output">
  <div class="output-head">
    <span class="output-label">{label || tr('devices.outputLabel')}</span>
    <button class="icon" title={tr('devices.copyOutput')} aria-label={tr('devices.copyOutput')} onclick={() => void workspaceFiles.copyText(text)}>
      <Icon name="copy" size={12} />
    </button>
  </div>
  <pre>{shown}</pre>
  {#if long}
    <button class="more" onclick={() => (all = !all)}>
      {all ? tr('devices.outputShowLess') : t('devices.outputShowAll', { count: lines.length })}
    </button>
  {/if}
</div>

<style>
  .output { width: 100%; margin: 4px 0 6px; border-radius: var(--rad-sm); background: var(--bg-pre); }
  .output-head { display: flex; align-items: center; gap: 8px; padding: 4px 6px 0; }
  .output-label { flex: 1; min-width: 0; overflow: hidden; color: var(--fg-primary); font: var(--fs-xs) var(--font-mono); font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
  .icon { display: grid; place-items: center; width: 24px; height: 24px; padding: 0; border: 0; background: transparent; color: var(--fg-tertiary); cursor: pointer; }
  .icon:hover { color: var(--fg-primary); }
  pre { max-height: 320px; overflow: auto; margin: 0; padding: 6px 10px 10px; background: transparent; font: var(--fs-xs) var(--font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  .more { margin: 0 0 4px 6px; padding: 2px 4px; border: 0; background: transparent; color: var(--acc); font: inherit; font-size: var(--fs-xs); cursor: pointer; }
  .more:hover { text-decoration: underline; }
</style>
