<script lang="ts">
  /**
   * A switch that gave up says why and what can be done about it. It stays
   * until the user chooses: a toast is gone before anyone has read it, and
   * a switch that simply stops leaves no idea what went on.
   */
  import { onMount } from 'svelte'
  import Icon from './Icon.svelte'
  import { formatBytes } from './diagnostics'
  import { currentLocale, t } from './i18n'

  let {
    name,
    launch = false,
    reason,
    message,
    seconds,
    exporting = false,
    result = null,
    error = '',
    onRetry,
    onTui,
    onExport,
  }: {
    /** Title of the view that could not be shown. */
    name: string
    launch?: boolean
    /** `timeout`: the view never came up. `error`: it failed to start. */
    reason: 'timeout' | 'error'
    /** The error, when there is one. */
    message: string
    /** How long the switch waited before giving up. */
    seconds: number
    exporting?: boolean
    result?: { path: string; bytes: number } | null
    error?: string
    onRetry: () => void
    onTui: () => void
    onExport: () => void
  } = $props()

  const tr = (key: string, params?: Record<string, string | number>) => {
    void $currentLocale
    return t(key, params)
  }

  let primary = $state<HTMLButtonElement>()
  onMount(() => primary?.focus())
</script>

<div class="backdrop" role="presentation">
  <div class="dlg" role="alertdialog" aria-modal="true" aria-labelledby="switch-failure-title" tabindex="-1">
    <div class="head">
      <Icon name="ban" size={16} />
      <div class="title" id="switch-failure-title">
        {reason === 'timeout' ? tr('extensions.switch.timeout', { name }) : tr(launch ? 'extensions.switch.launchFailed' : 'extensions.switch.errorTitle', { name })}
      </div>
    </div>
    <p class="msg">
      {reason === 'timeout' ? tr('extensions.switch.timeoutDetail', { name, seconds }) : tr('extensions.switch.errorDetail')}
    </p>
    {#if message}<pre>{message}</pre>{/if}
    <div class="actions">
      <button class="btn confirm" bind:this={primary} onclick={onRetry}>{tr('extensions.switch.retry')}</button>
      <button class="btn" onclick={onTui}>{tr('extensions.switch.backToTui')}</button>
      <button class="btn" onclick={onExport} disabled={exporting}>
        {exporting ? tr('settings.diagnostics.exporting') : tr('extensions.switch.report')}
      </button>
    </div>
    {#if result}
      <p class="status" role="status">{tr('settings.diagnostics.exported', { path: result.path, size: formatBytes(result.bytes) })}</p>
    {/if}
    {#if error}<p class="status error" role="alert">{tr('extensions.switch.exportFailed', { error })}</p>{/if}
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: var(--bg-modal-backdrop);
    backdrop-filter: var(--blur-modal);
    -webkit-backdrop-filter: var(--blur-modal);
    z-index: 3100;
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding-top: 20vh;
    animation: fadeIn 100ms ease-out;
  }
  @keyframes fadeIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .dlg {
    width: 600px;
    max-width: 90vw;
    background: var(--bg-elevated);
    border-radius: var(--rad-lg);
    box-shadow: var(--sh-modal);
    color: var(--fg-primary);
    padding: var(--sp-4);
    font-family: var(--font-ui);
    animation: slideIn 120ms ease-out;
  }
  @keyframes slideIn {
    from { transform: translateY(-8px); opacity: 0; }
    to { transform: translateY(0); opacity: 1; }
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    color: var(--st-err);
  }
  .title {
    font-size: var(--fs-md);
    font-weight: var(--fw-semi);
    color: var(--fg-primary);
  }
  .msg {
    margin-top: var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--fg-secondary);
    line-height: 1.6;
  }
  pre {
    max-height: 160px;
    margin: var(--sp-3) 0 0;
    padding: var(--sp-2) var(--sp-3);
    overflow: auto;
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-sm);
    background: var(--bg-base);
    color: var(--fg-primary);
    font-size: var(--fs-xs);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: var(--sp-4);
  }
  .btn {
    padding: 8px 14px;
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-sm);
    background: var(--bg-elevated);
    color: var(--fg-primary);
    font: inherit;
    cursor: pointer;
  }
  .btn.confirm {
    border-color: var(--acc);
    color: var(--acc);
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--acc) 10%, var(--bg-elevated));
  }
  .btn:focus-visible {
    outline: 2px solid var(--acc);
    outline-offset: 3px;
  }
  .status {
    margin: var(--sp-3) 0 0;
    font-size: var(--fs-xs);
    color: var(--fg-secondary);
    overflow-wrap: anywhere;
  }
  .status.error {
    color: var(--st-err);
  }
</style>
