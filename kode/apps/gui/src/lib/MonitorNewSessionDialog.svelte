<script lang="ts">
  import { onMount } from 'svelte'
  import Icon from './Icon.svelte'
  import MonitorDirectoryPicker from './MonitorDirectoryPicker.svelte'
  import { currentLocale, t } from './i18n'
  import {
    ipc,
    type ModelDiscoveryResult,
    type WorkerBackendOption,
    type WorkerSessionDto,
  } from './ipc'
  import {
    CUSTOM_MODEL_VALUE,
    isAbsoluteWorkerPath,
    monitorModelChoices,
    normalizeWorkerPath,
    workerPathBasename,
  } from './monitor_new_session'

  type Props = {
    workerId: string
    workerName: string
    recentCwds?: string[]
    onClose: () => void
    onCreated: (session: WorkerSessionDto) => void | Promise<void>
  }

  let {
    workerId,
    workerName,
    recentCwds = [],
    onClose,
    onCreated,
  }: Props = $props()
  let backends = $state<WorkerBackendOption[]>([])
  let backendKey = $state('')
  let cwd = $state('')
  let model = $state('')
  let customModel = $state('')
  let models = $state<ModelDiscoveryResult | null>(null)
  let loading = $state(true)
  let loadingModels = $state(false)
  let creating = $state(false)
  let bypass = $state(false)
  let browseOpen = $state(false)
  let error = $state('')
  let modelError = $state('')
  let modelGeneration = 0
  let tr = $derived.by(() => {
    void $currentLocale
    return t
  })
  const selectedBackend = $derived(backends.find((backend) => backend.key === backendKey))
  const modelChoices = $derived(monitorModelChoices(models, loadingModels))
  const normalizedCwd = $derived(normalizeWorkerPath(cwd))
  const cwdProblem = $derived(
    normalizedCwd && !isAbsoluteWorkerPath(normalizedCwd) ? tr('monitorNew.invalidCwd') : '',
  )
  const customModelProblem = $derived(
    model === CUSTOM_MODEL_VALUE && !customModel.trim()
      ? tr('monitorNew.invalidCustomModel')
      : '',
  )
  const canCreate = $derived(
    !!backendKey &&
      !loading &&
      !creating &&
      !cwdProblem &&
      !customModelProblem,
  )

  onMount(() => {
    void load()
  })

  async function load() {
    loading = true
    error = ''
    try {
      const reply = await ipc.cloudSyncWorkerBackends(workerId)
      backends = (reply.backends ?? []).filter((backend) => backend.enabled !== false)
      backendKey = backends[0]?.key ?? ''
      cwd = reply.home ?? ''
      void loadModels(backends[0])
    } catch (reason) {
      error = String(reason)
    } finally {
      loading = false
    }
  }

  async function loadModels(backend: WorkerBackendOption | undefined) {
    const generation = ++modelGeneration
    models = null
    model = ''
    customModel = ''
    modelError = ''
    loadingModels = !!backend?.model_flag
    if (!backend?.model_flag) return
    try {
      const result = await ipc.cloudSyncWorkerModels(workerId, backend.key)
      if (generation !== modelGeneration) return
      models = result
    } catch (reason) {
      if (generation !== modelGeneration) return
      modelError = String(reason)
    } finally {
      if (generation === modelGeneration) loadingModels = false
    }
  }

  function selectBackend(key: string) {
    backendKey = key
    bypass = false
    void loadModels(backends.find((backend) => backend.key === key))
  }

  function selectModel(value: string) {
    model = value
    if (value !== CUSTOM_MODEL_VALUE) customModel = ''
  }

  function chooseRecent(path: string) {
    cwd = normalizeWorkerPath(path)
  }

  async function create() {
    if (!canCreate) return
    creating = true
    error = ''
    try {
      const requestedModel = model === CUSTOM_MODEL_VALUE ? customModel.trim() : model.trim()
      const session = await ipc.cloudSyncWorkerCreateSession(workerId, {
        backend_key: backendKey,
        ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
        ...(requestedModel ? { model: requestedModel } : {}),
        ...(bypass && selectedBackend?.bypass_label ? { permission_mode: 'bypass' } : {}),
      })
      await onCreated(session)
    } catch (reason) {
      error = String(reason)
    } finally {
      creating = false
    }
  }
</script>

{#if browseOpen}
  <MonitorDirectoryPicker
    {workerId}
    initialPath={normalizedCwd}
    onClose={() => (browseOpen = false)}
    onPick={(path) => {
      cwd = normalizeWorkerPath(path)
      browseOpen = false
    }}
  />
{/if}

<div class="backdrop" role="presentation">
  <div
    class="dialog"
    role="dialog"
    tabindex="-1"
    aria-modal="true"
    aria-labelledby="monitor-new-session-title"
    onkeydown={(event) => {
      if (event.key === 'Escape' && !creating && !browseOpen) onClose()
    }}
  >
    <header>
      <div>
        <span class="eyebrow">{workerName}</span>
        <h2 id="monitor-new-session-title">{tr('monitorNew.title')}</h2>
      </div>
      <button class="icon" type="button" disabled={creating} aria-label={tr('devices.cancel')} onclick={onClose}>
        <Icon name="x" size={15} />
      </button>
    </header>

    <form
      onsubmit={(event) => {
        event.preventDefault()
        void create()
      }}
    >
      {#if loading}
        <div class="loading"><span class="spinner"></span>{tr('monitorNew.loading')}</div>
      {:else if backends.length === 0}
        <div class="empty">{tr('monitorNew.noAgents')}</div>
      {:else}
        <label>
          <span>{tr('monitorNew.agent')}</span>
          <select
            value={backendKey}
            disabled={creating}
            onchange={(event) => selectBackend((event.currentTarget as HTMLSelectElement).value)}
          >
            {#each backends as backend (backend.key)}
              <option value={backend.key}>{backend.display_name}</option>
            {/each}
          </select>
        </label>

        {#if selectedBackend?.model_flag}
          <div class="field">
            <label>
              <span>{tr('monitorNew.model')}</span>
              <select
                value={model}
                disabled={creating || loadingModels}
                onchange={(event) => selectModel((event.currentTarget as HTMLSelectElement).value)}
              >
                {#each modelChoices as choice (choice.value)}
                  <option value={choice.value}>
                    {choice.kind === 'default'
                      ? tr('monitorNew.modelDefault')
                      : choice.kind === 'custom'
                        ? tr('monitorNew.modelCustom')
                        : choice.label}
                  </option>
                {/each}
              </select>
            </label>
            {#if loadingModels}
              <p class="hint"><span class="spinner"></span>{tr('monitorNew.modelLoading')}</p>
            {:else if model === CUSTOM_MODEL_VALUE}
              <input
                bind:value={customModel}
                disabled={creating}
                spellcheck="false"
                autocomplete="off"
                placeholder={tr('monitorNew.modelCustomPlaceholder')}
                aria-label={tr('monitorNew.modelCustomPlaceholder')}
              />
              {#if customModelProblem}<p class="field-error">{customModelProblem}</p>{/if}
            {/if}
            {#if modelError}
              <p class="field-error">{modelError}</p>
              <button class="link" type="button" disabled={creating} onclick={() => void loadModels(selectedBackend)}>
                {tr('monitorNew.reloadModels')}
              </button>
            {/if}
            {#if models?.warning}<p class="hint">{models.warning}</p>{/if}
          </div>
        {/if}

        {#if selectedBackend?.bypass_label}
          <label class="toggle">
            <input type="checkbox" bind:checked={bypass} disabled={creating} />
            <span>
              <strong>{selectedBackend.bypass_label}</strong>
              <small>{tr('monitorNew.bypassHint')}</small>
            </span>
          </label>
        {/if}

        <div class="field">
          <label>
            <span>{tr('monitorNew.cwd')}</span>
            <div class="input-row">
              <input
                bind:value={cwd}
                disabled={creating}
                spellcheck="false"
                autocomplete="off"
                placeholder={tr('monitorNew.cwdPlaceholder')}
                onblur={() => (cwd = normalizedCwd)}
              />
              <button
                class="icon bordered"
                type="button"
                disabled={creating}
                aria-label={tr('monitorNew.browse')}
                title={tr('monitorNew.browse')}
                onclick={() => (browseOpen = true)}
              >
                <Icon name="folder-open" size={15} />
              </button>
            </div>
          </label>
          {#if cwdProblem}
            <p class="field-error">{cwdProblem}</p>
          {:else}
            <p class="hint">{tr('monitorNew.cwdHint')}</p>
          {/if}
        </div>

        {#if recentCwds.length > 0}
          <div class="recent">
            <span class="recent-title">{tr('monitorNew.recentProjects')}</span>
            <div class="recent-list">
              {#each recentCwds as path (path)}
                <button
                  class="recent-item"
                  class:selected={normalizedCwd === path}
                  type="button"
                  disabled={creating}
                  title={path}
                  onclick={() => chooseRecent(path)}
                >
                  <Icon name="folder" size={14} />
                  <span class="recent-name">{workerPathBasename(path)}</span>
                  <span class="recent-path">{path}</span>
                </button>
              {/each}
            </div>
          </div>
        {/if}

      {/if}

      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <footer>
        <button class="button secondary" type="button" disabled={creating} onclick={onClose}>{tr('devices.cancel')}</button>
        <button class="button primary" type="submit" disabled={!canCreate}>
          {#if creating}<span class="spinner"></span>{/if}
          {creating ? tr('monitorNew.creating') : tr('monitorNew.create')}
        </button>
      </footer>
    </form>
  </div>
</div>

<style>
  .backdrop { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 20px; background: var(--bg-modal-backdrop); backdrop-filter: var(--blur-modal); }
  .dialog { width: min(540px, 94vw); max-height: min(820px, 90vh); overflow: hidden; border: 1px solid var(--bd-default); border-radius: var(--rad-xl); background: var(--bg-dialog); box-shadow: var(--sh-modal); color: var(--fg-primary); font: var(--fs-md) var(--font-ui); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--bd-default); }
  header > div { display: grid; min-width: 0; }
  .eyebrow { overflow: hidden; color: var(--fg-tertiary); font: var(--fs-xs) var(--font-mono); letter-spacing: .05em; text-overflow: ellipsis; white-space: nowrap; }
  h2 { margin: 3px 0 0; font-size: var(--fs-lg); font-weight: 600; }
  form { display: flex; max-height: calc(min(820px, 90vh) - 74px); flex-direction: column; gap: 14px; overflow-y: auto; padding: 18px; }
  label { display: grid; gap: 6px; color: var(--fg-secondary); font-size: var(--fs-sm); }
  .field { display: grid; gap: 6px; }
  input, select { width: 100%; height: 34px; padding: 0 10px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-input); color: var(--fg-primary); font: var(--fs-sm) var(--font-ui); outline: none; }
  input:focus, select:focus { border-color: var(--bd-focus); }
  .input-row { display: grid; grid-template-columns: minmax(0, 1fr) 34px; gap: 6px; }
  .loading, .empty { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 100px; color: var(--fg-tertiary); }
  .error, .field-error { margin: 0; color: var(--st-err); font-size: var(--fs-sm); }
  .hint { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--fg-tertiary); font-size: var(--fs-xs); }
  .link { justify-self: start; padding: 0; border: 0; background: transparent; color: var(--acc); font: var(--fs-xs) var(--font-ui); cursor: pointer; }
  .link:disabled { opacity: .5; cursor: default; }
  .recent { display: grid; gap: 7px; min-width: 0; }
  .recent-title { color: var(--fg-secondary); font-size: var(--fs-sm); }
  .recent-list { display: grid; overflow: hidden; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-input); }
  .recent-item { display: grid; grid-template-columns: 16px minmax(0, auto) minmax(0, 1fr); align-items: center; gap: 7px; min-height: 32px; padding: 0 9px; border: 0; border-bottom: 1px solid var(--bd-default); background: transparent; color: var(--fg-secondary); font: var(--fs-xs) var(--font-ui); text-align: left; cursor: pointer; }
  .recent-item:last-child { border-bottom: 0; }
  .recent-item:hover:not(:disabled), .recent-item.selected { background: var(--bg-hover); color: var(--fg-primary); }
  .recent-item:disabled { opacity: .55; cursor: default; }
  .recent-name { overflow: hidden; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
  .recent-path { min-width: 0; overflow: hidden; color: var(--fg-tertiary); font-family: var(--font-mono); text-align: right; text-overflow: ellipsis; white-space: nowrap; }
  .toggle { grid-template-columns: 18px minmax(0, 1fr); align-items: start; gap: 8px; padding: 10px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-input); cursor: pointer; }
  .toggle input { width: 15px; height: 15px; margin: 2px 0 0; padding: 0; accent-color: var(--acc); }
  .toggle span { display: grid; gap: 2px; min-width: 0; }
  .toggle strong { color: var(--fg-primary); font-size: var(--fs-sm); font-weight: 500; }
  .toggle small { color: var(--fg-tertiary); font-size: var(--fs-xs); }
  footer { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
  .button { min-height: 32px; padding: 0 14px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); font: var(--fs-sm) var(--font-ui); cursor: pointer; }
  .button.secondary { background: transparent; color: var(--fg-secondary); }
  .button.primary { border-color: var(--acc); background: var(--action); color: var(--fg-on-accent); }
  .button:disabled, .icon:disabled { opacity: .5; cursor: default; }
  .icon { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--rad-sm); background: transparent; color: var(--fg-secondary); cursor: pointer; }
  .icon.bordered { width: 34px; height: 34px; border: 1px solid var(--bd-default); }
  .icon:hover:not(:disabled) { background: var(--bg-hover); color: var(--fg-primary); }
  .spinner { width: 13px; height: 13px; border: 2px solid color-mix(in srgb, currentColor 28%, transparent); border-top-color: currentColor; border-radius: 50%; animation: spin .7s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
