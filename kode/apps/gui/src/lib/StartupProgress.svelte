<script lang="ts">
  import { currentLocale, t } from './i18n'
  let { steps = [], current = 0, detail = '', percent, retry = () => location.reload() }: {
    steps?: readonly string[]
    current?: number
    detail?: string
    percent?: number
    retry?: () => void
  } = $props()
  const tr = $derived.by(() => { void $currentLocale; return t })
  const label = $derived(detail || tr(`app.startup.${steps[current]}`))
  const value = $derived(Math.max(0, Math.min(100, percent ?? (current + 0.5) * 100 / Math.max(1, steps.length))))
  let slow = $state(false)
  $effect(() => {
    void label
    void value
    slow = false
    const timer = setTimeout(() => { slow = true }, 10000)
    return () => clearTimeout(timer)
  })
</script>

<div class="loading" role="status" aria-live="polite">
  <span class="kode-mark" aria-hidden="true"></span>
  <div class="track"><div style:width={value + '%'}></div></div>
  {#key label}<span class="label" title={label}>{label}</span>{/key}
  {#if slow}
    <div class="slow">{tr('app.startup.slow')} <button onclick={retry}>{tr('extensions.switch.retry')}</button></div>
  {/if}
</div>

<style>
  .loading { display: grid; justify-items: center; width: min(90%, 520px); color: var(--fg-tertiary); font: 12.5px/1.5 var(--font-ui); }
  .kode-mark { width: 80px; height: 80px; }
  .track { margin: 30px 0 13px; width: min(100%, 200px); height: 3px; border-radius: 99px; background: var(--bd-default); }
  .track div { height: 100%; border-radius: inherit; background: var(--acc); transition: width 320ms ease; }
  .label { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .slow { margin-top: 12px; text-align: center; }
  button { border-radius: 99px; border: 0; padding: 5px 12px; background: var(--acc-soft); color: var(--acc); cursor: pointer; }
  @media (prefers-reduced-motion: no-preference) {
    .label, .slow { animation: reveal 180ms ease; }
    @keyframes reveal { from { opacity: .45; } }
  }
</style>
