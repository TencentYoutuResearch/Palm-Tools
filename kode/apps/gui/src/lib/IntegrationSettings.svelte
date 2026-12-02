<script lang="ts">
  import { onMount } from 'svelte'
  import { invoke } from '@tauri-apps/api/core'
  import { currentLocale, t } from './i18n'
  type Settings = {
    messaging_enabled: boolean
    memory_enabled: boolean
    worktree_root_dir?: string
    worktree_auto_cleanup?: boolean
    worktree_cleanup_ttl_hours?: number
    worktree_auto_prune?: boolean
  }
  let settings: Settings | null = $state(null)
  let rootDirDraft = $state('')
  let rootDirDirty = $state(false)
  let busy = $state(false), error = $state('')
  let revision = 0
  let outcomes: { backend: string; success: boolean; error?: string }[] = $state([])
  const tr = (key: string) => { $currentLocale; return t(key) }
  function applyLoaded(next: Settings) {
    settings = next
    if (!rootDirDirty) rootDirDraft = next.worktree_root_dir ?? ''
  }
  async function refresh() {
    busy = true; error = ''
    try { const result = await invoke<{ settings: Settings }>('integration_action', { action: 'status' }); applyLoaded(result.settings) }
    catch (e) { error = String(e) }
    finally { busy = false }
  }
  async function patchSettings(payload: Record<string, unknown>) {
    if (!settings || busy) return
    revision++
    busy = true; error = ''
    try {
      const next = await invoke<Settings>('integration_action', { action: 'configure', payload })
      if ('worktree_root_dir' in payload) rootDirDirty = false
      applyLoaded(next)
    } catch (e) { error = String(e) }
    finally { busy = false }
  }
  async function toggle(key: 'messaging_enabled' | 'memory_enabled' | 'worktree_auto_cleanup' | 'worktree_auto_prune') {
    if (!settings || busy) return
    const current = key === 'worktree_auto_cleanup' || key === 'worktree_auto_prune'
      ? (settings[key] ?? true)
      : Boolean(settings[key])
    await patchSettings({ [key]: !current })
  }
  async function saveRootDir(nextValue?: string) {
    const value = (nextValue ?? rootDirDraft).trim()
    rootDirDraft = value
    await patchSettings({ worktree_root_dir: value })
  }
  async function setupAgents() {
    busy = true; error = ''; outcomes = []
    try { outcomes = await invoke<typeof outcomes>('setup_shared_services') }
    catch (e) { error = String(e) }
    finally { busy = false }
  }
  onMount(() => {
    let alive = true
    void refresh()
    const timer = setInterval(async () => {
      if (busy) return
      const before = revision
      try { const result = await invoke<{ settings: Settings }>('integration_action', { action: 'status' }); if (alive && !busy && revision === before) applyLoaded(result.settings) } catch { /* Keep the last settings during a reconnect. */ }
    }, 5000)
    return () => { alive = false; clearInterval(timer) }
  })
</script>

<section aria-busy={busy}>
  <h2>{tr('settings.integrations.title')}</h2>
  <p class="description">{tr('settings.integrations.description')}</p>
  {#if settings}
    {#each ['messaging_enabled', 'memory_enabled'] as key}
      <div class="feature">
        <div>
          <h3 id={`integration-${key}`}>{tr(`settings.integrations.${key}`)}</h3>
          <p>{tr(`settings.integrations.${key}Description`)}</p>
        </div>
        <button class="toggle" class:enabled={Boolean(settings[key as 'messaging_enabled' | 'memory_enabled'])} type="button" role="switch" aria-checked={Boolean(settings[key as 'messaging_enabled' | 'memory_enabled'])} aria-labelledby={`integration-${key}`} disabled={busy} onclick={() => toggle(key as 'messaging_enabled' | 'memory_enabled')}><span></span></button>
      </div>
    {/each}
    <div class="setup">
      <h3>{tr('settings.integrations.worktreeTitle')}</h3>
      <p class="description">{tr('settings.integrations.worktreeDescription')}</p>
      <div class="feature stack">
        <div>
          <h3 id="integration-worktree-root">{tr('settings.integrations.worktreeRootDir')}</h3>
          <p>{tr('settings.integrations.worktreeRootDirDescription')}</p>
        </div>
        <div class="path-row">
          <input
            class="path-input"
            type="text"
            aria-labelledby="integration-worktree-root"
            placeholder="~/.local/share/kode/worktrees"
            value={rootDirDraft}
            disabled={busy}
            oninput={(e) => { rootDirDraft = (e.currentTarget as HTMLInputElement).value; rootDirDirty = true }}
          />
          <button class="retry" type="button" disabled={busy || rootDirDraft.trim() === (settings.worktree_root_dir ?? '')} onclick={() => saveRootDir()}>{tr('settings.integrations.worktreeRootDirSave')}</button>
          {#if (settings.worktree_root_dir ?? '') !== '' || rootDirDraft.trim() !== ''}
            <button class="retry" type="button" disabled={busy} onclick={() => saveRootDir('')}>{tr('settings.integrations.worktreeRootDirReset')}</button>
          {/if}
        </div>
      </div>
      {#each ['worktree_auto_cleanup', 'worktree_auto_prune'] as key}
        {@const enabled = settings[key as 'worktree_auto_cleanup' | 'worktree_auto_prune'] ?? true}
        <div class="feature">
          <div>
            <h3 id={`integration-${key}`}>{tr(`settings.integrations.${key}`)}</h3>
            <p>{tr(`settings.integrations.${key}Description`)}</p>
          </div>
          <button class="toggle" class:enabled type="button" role="switch" aria-checked={enabled} aria-labelledby={`integration-${key}`} disabled={busy} onclick={() => toggle(key as 'worktree_auto_cleanup' | 'worktree_auto_prune')}><span></span></button>
        </div>
      {/each}
      <div class="feature">
        <div>
          <h3 id="integration-worktree-ttl">{tr('settings.integrations.worktreeCleanupTtl')}</h3>
          <p>{tr('settings.integrations.worktreeCleanupTtlDescription')}</p>
        </div>
        <select
          class="ttl-select"
          aria-labelledby="integration-worktree-ttl"
          value={String(settings.worktree_cleanup_ttl_hours ?? 72)}
          disabled={busy || !(settings.worktree_auto_cleanup ?? true)}
          onchange={(e) => patchSettings({ worktree_cleanup_ttl_hours: Number((e.currentTarget as HTMLSelectElement).value) })}
        >
          <option value="24">{tr('settings.integrations.worktreeTtl24h')}</option>
          <option value="72">{tr('settings.integrations.worktreeTtl72h')}</option>
          <option value="168">{tr('settings.integrations.worktreeTtl168h')}</option>
          <option value="336">{tr('settings.integrations.worktreeTtl336h')}</option>
        </select>
      </div>
    </div>
    <div class="setup">
      <h3>{tr('settings.integrations.agentAccess')}</h3>
      <p class="description">{tr('settings.integrations.agentAccessDescription')}</p>
      <button class="retry" type="button" disabled={busy} onclick={setupAgents}>{tr(busy ? 'settings.integrations.configuring' : 'settings.integrations.configureAgents')}</button>
      {#if outcomes.length}
        <ul aria-live="polite">
          {#each outcomes as outcome}
            <li class:error={!outcome.success}>{outcome.backend}: {outcome.success ? tr('settings.integrations.configured') : outcome.error}</li>
          {/each}
        </ul>
      {/if}
    </div>
  {:else if busy}
    <p role="status">{tr('settings.integrations.loading')}</p>
  {/if}
  {#if error}
    <p class="error" role="alert">{error}</p>
    <button class="retry" type="button" disabled={busy} onclick={refresh}>{tr('settings.integrations.retry')}</button>
  {/if}
</section>

<style>
  section { max-width: 680px; }
  h2 { margin: 0 0 8px; font-size: 19px; font-weight: 600; }
  .description { margin: 0 0 24px; color: var(--fg-tertiary); line-height: 1.6; }
  .feature { display: flex; justify-content: space-between; align-items: center; gap: 24px; padding: 18px 0; border-bottom: 1px solid var(--bd-default); }
  .feature.stack { flex-direction: column; align-items: stretch; gap: 12px; }
  .feature > div { min-width: 0; }
  .path-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .path-input { flex: 1 1 280px; min-width: 0; padding: 6px 10px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .ttl-select { flex: none; padding: 6px 10px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; font-size: 13px; }
  h3 { margin: 0 0 6px; font-size: 14px; font-weight: 600; }
  .feature p { margin: 0; font-size: 13px; line-height: 1.6; color: var(--fg-tertiary); }
  .toggle { flex: none; display: flex; align-items: center; width: 38px; height: 22px; padding: 3px; border: 1px solid var(--bd-default); border-radius: 12px; background: var(--bg-elevated); cursor: pointer; }
  .toggle span { width: 14px; height: 14px; border-radius: 50%; background: var(--fg-tertiary); }
  .toggle.enabled { background: var(--acc); border-color: var(--acc); justify-content: flex-end; }
  .toggle.enabled span { background: var(--bg-base); }
  button:focus-visible { outline: 2px solid var(--acc); outline-offset: 3px; }
  button:disabled { opacity: .55; cursor: wait; }
  .error { color: var(--st-err); overflow-wrap: anywhere; }
  .retry { padding: 6px 12px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; cursor: pointer; }
  .setup { margin-top: 28px; }
  .setup .description { margin-bottom: 14px; font-size: 13px; }
  ul { padding-left: 20px; font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
</style>
