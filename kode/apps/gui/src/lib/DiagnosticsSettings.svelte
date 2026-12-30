<script lang="ts">
  import { currentLocale, t } from './i18n'
  import { describeError, diag, diagError, diagnosticsContext, exportDiagnostics, formatBytes } from './diagnostics'
  let tr = $derived.by(() => { void $currentLocale; return (key: string, params?: Record<string, string | number>) => t(key, params) })
  let busy = $state(false)
  let result = $state<{ path: string; bytes: number } | null>(null)
  let error = $state('')
  async function exportNow() {
    busy = true
    error = ''
    result = null
    try {
      const exported = await exportDiagnostics(diagnosticsContext())
      if (exported) {
        result = exported
        diag('info', 'diagnostics', 'report exported', { bytes: exported.bytes })
      }
    } catch (e) {
      error = describeError(e)
      diagError('diagnostics', 'exporting the report failed', e)
    } finally {
      busy = false
    }
  }
</script>

<section>
  <h2>{tr('settings.diagnostics.title')}</h2>
  <p>{tr('settings.diagnostics.description')}</p>
  <div class="actions">
    <button class="primary" disabled={busy} onclick={() => void exportNow()}>
      {busy ? tr('settings.diagnostics.exporting') : tr('settings.diagnostics.export')}
    </button>
  </div>
  {#if result}
    <p class="status" role="status">{tr('settings.diagnostics.exported', { path: result.path, size: formatBytes(result.bytes) })}</p>
  {/if}
  {#if error}
    <p class="error" role="alert">{tr('extensions.switch.exportFailed', { error })}</p>
  {/if}
  <p class="hint">{tr('settings.diagnostics.logHint')}</p>
</section>

<style>
  section { max-width: 640px; }
  h2 { margin: 0 0 8px; font-size: 18px; color: var(--fg-primary); }
  p { color: var(--fg-secondary); line-height: 1.6; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 20px; }
  button { padding: 9px 14px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-elevated); color: var(--fg-primary); font: inherit; cursor: pointer; }
  button.primary { border-color: var(--acc); color: var(--acc); }
  button:disabled { opacity: .5; cursor: default; }
  button:hover:not(:disabled) { background: color-mix(in srgb, var(--acc) 10%, var(--bg-elevated)); }
  button:focus-visible { outline: 2px solid var(--acc); outline-offset: 3px; }
  .status { margin-top: 16px; font-size: var(--fs-sm); overflow-wrap: anywhere; }
  .error { margin-top: 16px; font-size: var(--fs-sm); color: var(--st-err); overflow-wrap: anywhere; }
  .hint { display: block; margin-top: 8px; font-size: 12px; }
  .actions { padding: 14px; border: 1px solid var(--bd-default); background: var(--bg-card); border-radius: 14px; }
</style>
