<script lang="ts">
  import { onMount } from 'svelte'
  import { invoke } from './host_bridge.ts'
  import { currentLocale, t } from './i18n'
  type Settings = {
    messaging_enabled: boolean
    memory_enabled: boolean
    worktree_root_dir?: string
    worktree_auto_cleanup?: boolean
    worktree_cleanup_ttl_hours?: number
    worktree_auto_prune?: boolean
    session_lifecycle_enabled?: boolean
    session_idle_minutes?: number
    session_archive_retention_days?: number
    session_max_children?: number
    session_recent_days?: number
  }
  type LifecycleNumberKey = 'session_idle_minutes' | 'session_archive_retention_days' | 'session_max_children' | 'session_recent_days'
  type LifecycleField = { key: LifecycleNumberKey; min: number; max: number; fallback: number; label: string }
  /** Bounds and defaults mirror `session_lifecycle::Policy::validate` / `Settings::default`. */
  const LIFECYCLE_FIELDS: LifecycleField[] = [
    { key: 'session_idle_minutes', min: 1, max: 10080, fallback: 1440, label: 'idleMinutes' },
    { key: 'session_archive_retention_days', min: 1, max: 3650, fallback: 30, label: 'archiveRetentionDays' },
    { key: 'session_max_children', min: 1, max: 64, fallback: 10, label: 'maxChildren' },
    { key: 'session_recent_days', min: 1, max: 3650, fallback: 7, label: 'recentDays' },
  ]
  type Digest = { enabled: boolean; content_language?: string | null; on_child_report?: boolean; bot_overrides: Record<string, boolean | string[]>; idle_minutes: number; max_daily_proposals: number }
  type DigestNumberField = 'idle_minutes'
  const DIGEST_CHOICES: { field: DigestNumberField; label: string; options: number[] }[] = [
    { field: 'idle_minutes', label: 'digestIdleMinutes', options: [5, 10, 15, 30] },

  ]
  let digest = $state<Digest | null>(null)
  onMount(() => { void invoke<Digest>('integration_action', { action: 'auto_digest' }).then(value => { digest = value }, () => {}) })
  async function saveDigest(patch: Partial<Digest>) {
    if (!digest || busy) return
    const payload = { ...$state.snapshot(digest), ...patch }
    busy = true
    error = ''
    try { digest = await invoke<Digest>('integration_action', { action: 'auto_digest', payload }) }
    catch (e) { error = String(e) }
    finally { busy = false }
  }
  let settings: Settings | null = $state(null)
  let rootDirDraft = $state('')
  let rootDirDirty = $state(false)
  let lifecycleDrafts: Record<LifecycleNumberKey, string> = $state({
    session_idle_minutes: '1440',
    session_archive_retention_days: '30',
    session_max_children: '10',
    session_recent_days: '7',
  })
  let lifecycleDirty: Record<string, boolean> = $state({})
  let busy = $state(false), error = $state('')
  let revision = 0
  let outcomes: { backend: string; success: boolean; error?: string }[] = $state([])
  const tr = (key: string, params?: Parameters<typeof t>[1]) => { $currentLocale; return t(key, params) }
  function applyLoaded(next: Settings) {
    settings = next
    if (!rootDirDirty) rootDirDraft = next.worktree_root_dir ?? ''
    for (const field of LIFECYCLE_FIELDS) {
      if (!lifecycleDirty[field.key]) lifecycleDrafts[field.key] = String(next[field.key] ?? field.fallback)
    }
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
  async function toggle(key: 'messaging_enabled' | 'memory_enabled' | 'worktree_auto_cleanup' | 'worktree_auto_prune' | 'session_lifecycle_enabled') {
    if (!settings || busy) return
    const current = key === 'worktree_auto_cleanup' || key === 'worktree_auto_prune' || key === 'session_lifecycle_enabled'
      ? (settings[key] ?? true)
      : Boolean(settings[key])
    await patchSettings({ [key]: !current })
  }
  async function saveLifecycleNumber(field: LifecycleField) {
    const raw = lifecycleDrafts[field.key].trim()
    const value = Number(raw)
    if (!raw || !Number.isInteger(value) || value < field.min || value > field.max) {
      error = tr('settings.lifecycle.invalidValue', { min: field.min, max: field.max })
      return
    }
    if (value === (settings?.[field.key] ?? field.fallback)) {
      lifecycleDirty[field.key] = false
      return
    }
    error = ''
    await patchSettings({ [field.key]: value })
    // Only drop the draft once the backend confirms the new value; a failed
    // configure must not silently discard what the user typed.
    if ((settings?.[field.key] ?? field.fallback) === value) lifecycleDirty[field.key] = false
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
    {#if digest}
      <div class="feature stack">
        <div class="digest-heading">
          <div>
            <h3 id="digest">{tr('settings.integrations.digest')}</h3>
            <p>{tr('settings.integrations.digestDescription')}</p>
          </div>
          <button class="toggle" class:enabled={digest.enabled} type="button" role="switch" aria-checked={digest.enabled}
            aria-labelledby="digest" disabled={busy} onclick={() => digest && saveDigest({ enabled: !digest.enabled })}><span></span></button>
        </div>
        <div class="digest-row">
          <label for="memory-content-language">{tr('settings.integrations.memoryContentLanguage')}</label>
          <select id="memory-content-language" class="digest-select" disabled={busy}
            value={digest.content_language ?? ''}
            onchange={(event) => saveDigest({ content_language: event.currentTarget.value || null })}>
            <option value="">{tr('settings.integrations.memoryFollowSystem')}</option>
            {#each [...new Set(['en', 'zh-CN', 'ja', 'es', 'fr', 'de', 'ru', 'pt-BR', ...(digest.content_language ? [digest.content_language] : [])])] as locale (locale)}
              <option value={locale}>{new Intl.DisplayNames([$currentLocale], { type: 'language' }).of(locale)}</option>
            {/each}
          </select>
        </div>
        {#if digest.enabled}
          <div class="digest-options" role="group" aria-labelledby="digest">
            <section class="digest-group" aria-label={tr('settings.integrations.digestTriggers')}>
              <h4>{tr('settings.integrations.digestTriggers')}</h4>
              <div class="digest-row">
                <span id="digest-child-report">{tr('settings.integrations.digestChildReport')}</span>
                <button class="toggle" class:enabled={digest.on_child_report !== false} type="button" role="switch"
                  aria-checked={digest.on_child_report !== false} aria-labelledby="digest-child-report" disabled={busy}
                  onclick={() => digest && saveDigest({ on_child_report: digest.on_child_report === false })}><span></span></button>
              </div>
              {#each DIGEST_CHOICES as { field, label, options } (field)}
                <div class="digest-row">
                  <span id={`digest-${field}`}>{tr(`settings.integrations.${label}`)}</span>
                  <div class="digest-segmented" role="group" aria-labelledby={`digest-${field}`}>
                    {#each [...new Set([...options, digest[field]])].sort((a, b) => a - b) as value (value)}
                      <button type="button" disabled={busy} aria-pressed={digest[field] === value}
                        onclick={() => digest && saveDigest({ [field]: value })}>{tr('settings.integrations.digestMinutesShort', { value })}</button>
                    {/each}
                  </div>
                </div>
              {/each}
            </section>
            <section class="digest-group" aria-label={tr('settings.integrations.digestQuota')}>
              <h4>{tr('settings.integrations.digestQuota')}</h4>
              <div class="digest-row">
                <div class="digest-row-copy">
                  <label for="digest-max_daily_proposals">{tr('settings.integrations.digestDailyLimit')}</label>
                  <p class="row-desc">{tr('settings.integrations.digestQuotaHelp')}</p>
                </div>
                <select id="digest-max_daily_proposals" class="digest-select" disabled={busy} value={digest.max_daily_proposals}
                  onchange={(event) => saveDigest({ max_daily_proposals: Number(event.currentTarget.value) })}>
                  {#each Array.from({ length: 50 }, (_, index) => index + 1) as value (value)}
                    <option {value}>{value}</option>
                  {/each}
                </select>
              </div>
            </section>
          </div>
        {/if}
      </div>
    {/if}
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
      <h3>{tr('settings.lifecycle.settingsTitle')}</h3>
      <p class="description">{tr('settings.lifecycle.settingsDescription')}</p>
      <div class="feature">
        <div>
          <h3 id="integration-session_lifecycle_enabled">{tr('settings.lifecycle.enabled')}</h3>
          <p>{tr('settings.lifecycle.enabledDescription')}</p>
        </div>
        <button class="toggle" class:enabled={settings.session_lifecycle_enabled ?? true} type="button" role="switch" aria-checked={settings.session_lifecycle_enabled ?? true} aria-labelledby="integration-session_lifecycle_enabled" disabled={busy} onclick={() => toggle('session_lifecycle_enabled')}><span></span></button>
      </div>
      {#each LIFECYCLE_FIELDS as field (field.key)}
        <div class="feature">
          <div>
            <h3 id={`integration-${field.key}`}>{tr(`settings.lifecycle.${field.label}`)}</h3>
            <p>{tr(`settings.lifecycle.${field.label}Description`)}</p>
            <p class="range">{tr('settings.lifecycle.range', { min: field.min, max: field.max, default: field.fallback })}</p>
          </div>
          <div class="number-row">
            <input
              class="number-input"
              type="number"
              min={field.min}
              max={field.max}
              step="1"
              aria-labelledby={`integration-${field.key}`}
              value={lifecycleDrafts[field.key]}
              disabled={busy}
              oninput={(e) => { lifecycleDrafts[field.key] = (e.currentTarget as HTMLInputElement).value; lifecycleDirty[field.key] = true }}
            />
            <button class="retry" type="button" disabled={busy || !lifecycleDirty[field.key]} onclick={() => saveLifecycleNumber(field)}>{tr('settings.lifecycle.save')}</button>
          </div>
        </div>
      {/each}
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
  .feature { display: flex; justify-content: space-between; align-items: center; gap: 24px; padding: 14px; margin-bottom: 10px; border-radius: 14px; background: var(--bg-card); border: 1px solid var(--bd-default); }
  .feature.stack { flex-direction: column; align-items: stretch; gap: 12px; }
  .feature > div { min-width: 0; }
  .digest-heading, .digest-row { display: flex; justify-content: space-between; align-items: center; gap: 12px 24px; }
  .digest-options { margin-inline-start: 4px; padding: 8px 12px; border-inline-start: 2px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); }
  .digest-group + .digest-group { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--bd-default); }
  .digest-group h4 { margin: 0 0 2px; font-size: 11px; font-weight: 600; letter-spacing: .04em; color: var(--fg-tertiary); }
  .digest-row { flex-wrap: wrap; min-height: 44px; padding: 6px 0; font-size: 13px; }
  .digest-row > span, .digest-row-copy { flex: 1 1 220px; min-width: 0; }
  .digest-row-copy { display: grid; gap: 2px; }
  .digest-row-copy .row-desc { font-size: 12px; line-height: 1.5; color: var(--fg-tertiary); }
  .digest-row + .digest-row { border-top: 1px solid var(--bd-default); }
  .digest-group:first-child .digest-row:first-of-type { border-top: 0; }
  .digest-segmented { display: flex; gap: 2px; padding: 2px; border: 1px solid var(--bd-default); border-radius: 999px; background: var(--bg-base); }
  .digest-segmented button { min-width: 32px; padding: 4px 8px; border: 1px solid transparent; border-radius: 999px; background: none; color: var(--fg-secondary); font: inherit; cursor: pointer; }
  .digest-segmented button:hover:not(:disabled) { color: inherit; }
  .digest-segmented button[aria-pressed="true"] { border-color: var(--bd-default); background: var(--bg-elevated); color: inherit; }
  .digest-select { flex: none; padding: 6px 10px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; font-size: 13px; }
  @media (max-width: 520px) {
    .digest-row { align-items: flex-start; }
    .digest-row > span, .digest-row-copy { flex-basis: 100%; }
  }
  .path-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .number-row { flex: none; display: flex; gap: 8px; align-items: center; }
  .number-input { width: 82px; padding: 6px 10px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; font-size: 13px; }
  .feature p.range { margin-top: 6px; font-size: 12px; color: var(--fg-tertiary); }
  .path-input { flex: 1 1 280px; min-width: 0; padding: 6px 10px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .ttl-select { flex: none; padding: 6px 10px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; font-size: 13px; }
  h3 { margin: 0 0 6px; font-size: 14px; font-weight: 600; }
  .feature p { margin: 0; font-size: 13px; line-height: 1.6; color: var(--fg-tertiary); }
  .toggle { flex: none; display: flex; align-items: center; width: 34px; height: 18px; padding: 1px; border: 1px solid var(--bd-default); border-radius: 12px; background: var(--bg-elevated); cursor: pointer; }
  .toggle span { width: 14px; height: 14px; border-radius: 50%; background: var(--fg-tertiary); }
  .toggle.enabled { background: var(--action); border-color: var(--action); justify-content: flex-end; }
  .toggle.enabled span { background: white; }
  button:focus-visible { outline: 2px solid var(--acc); outline-offset: 3px; }
  button:disabled { opacity: .55; cursor: wait; }
  .error { color: var(--st-err); overflow-wrap: anywhere; }
  .retry { padding: 6px 12px; border: 1px solid var(--bd-default); border-radius: 6px; background: var(--bg-elevated); color: inherit; cursor: pointer; }
  .setup { margin-top: 28px; }
  .setup .description { margin-bottom: 14px; font-size: 13px; }
  ul { padding-left: 20px; font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
</style>
