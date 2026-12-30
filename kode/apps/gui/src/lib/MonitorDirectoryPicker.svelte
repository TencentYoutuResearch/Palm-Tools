<script lang="ts">
  import { onMount } from 'svelte'
  import Icon from './Icon.svelte'
  import { currentLocale, t } from './i18n'
  import { ipc, type WorkerDirectoryListing } from './ipc'
  import { normalizeWorkerPath } from './monitor_new_session'
  import { outsidePressClose } from './outside_close'

  type Props = {
    workerId: string
    initialPath: string
    onPick: (path: string) => void
    onClose: () => void
  }

  let { workerId, initialPath, onPick, onClose }: Props = $props()
  let listing = $state<WorkerDirectoryListing | null>(null)
  // initialPath is the modal's starting snapshot; browsing stays local.
  // svelte-ignore state_referenced_locally
  let pathInput = $state(normalizeWorkerPath(initialPath))
  let showHidden = $state(false)
  let loading = $state(false)
  let error = $state('')
  let generation = 0
  let tr = $derived.by(() => {
    void $currentLocale
    return t
  })
  const directories = $derived(
    (listing?.entries ?? []).filter((entry) => entry.is_dir),
  )
  const canPick = $derived(
    !loading &&
      !error &&
      !!listing &&
      pathInput.trim() === listing.path,
  )

  onMount(() => {
    void load(initialPath)
  })

  async function load(path: string | null) {
    const current = ++generation
    loading = true
    error = ''
    try {
      const next = await ipc.cloudSyncWorkerDirectories(
        workerId,
        path ? normalizeWorkerPath(path) || null : null,
        showHidden,
      )
      if (current !== generation) return
      const normalizedPath = normalizeWorkerPath(next.path)
      listing = {
        ...next,
        path: normalizedPath,
        parent: next.parent ? normalizeWorkerPath(next.parent) : next.parent,
        entries: next.entries.map((entry) => ({
          ...entry,
          path: normalizeWorkerPath(entry.path),
        })),
      }
      pathInput = normalizedPath
    } catch (reason) {
      if (current !== generation) return
      listing = null
      error = String(reason)
    } finally {
      if (current === generation) loading = false
    }
  }

  function toggleHidden() {
    showHidden = !showHidden
    void load(listing?.path ?? (pathInput.trim() || null))
  }

  function jump() {
    void load(normalizeWorkerPath(pathInput) || null)
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="backdrop" use:outsidePressClose={{ onClose }} role="presentation">
  <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="monitor-directory-title">
    <header>
      <div class="title">
        <span class="icon"><Icon name="folder-open" size={17} /></span>
        <div>
          <h2 id="monitor-directory-title">{tr('monitorNew.browseTitle')}</h2>
          <p>{tr('monitorNew.browseHint')}</p>
        </div>
      </div>
      <button class="icon-button" type="button" aria-label={tr('devices.cancel')} onclick={onClose}>
        <Icon name="x" size={15} />
      </button>
    </header>

    <div class="path-row">
      <button
        class="icon-button bordered"
        type="button"
        disabled={loading || !listing?.parent}
        aria-label={tr('monitorNew.parent')}
        title={tr('monitorNew.parent')}
        onclick={() => listing?.parent && void load(listing.parent)}
      >
        <Icon name="arrow-up" size={15} />
      </button>
      <input
        bind:value={pathInput}
        disabled={loading}
        spellcheck="false"
        autocomplete="off"
        aria-label={tr('monitorNew.path')}
        placeholder={tr('monitorNew.pathPlaceholder')}
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            jump()
          }
        }}
      />
      <button class="button secondary" type="button" disabled={loading} onclick={jump}>
        {tr('monitorNew.go')}
      </button>
      <button
        class="icon-button bordered"
        class:active={showHidden}
        type="button"
        disabled={loading}
        aria-label={showHidden ? tr('monitorNew.hideHidden') : tr('monitorNew.showHidden')}
        title={showHidden ? tr('monitorNew.hideHidden') : tr('monitorNew.showHidden')}
        onclick={toggleHidden}
      >
        <Icon name={showHidden ? 'eye-off' : 'eye'} size={15} />
      </button>
    </div>

    <div class="summary">
      <span class="current" title={listing?.path ?? pathInput}>{listing?.path ?? pathInput}</span>
      {#if listing}
        <span class="count">
          {directories.length}{listing.truncated ? '+' : ''} {tr('monitorNew.folders')}
        </span>
      {/if}
    </div>

    <div class="body" aria-busy={loading}>
      {#if loading}
        <div class="state"><span class="spinner"></span>{tr('monitorNew.loadingDirectory')}</div>
      {:else if error}
        <div class="state error">
          <span>{error}</span>
          <button class="button secondary" type="button" onclick={jump}>{tr('monitorNew.retry')}</button>
        </div>
      {:else if directories.length === 0}
        <div class="state">{tr('monitorNew.noFolders')}</div>
      {:else}
        <div class="entries">
          {#each directories as entry (entry.path)}
            <button class="entry" type="button" onclick={() => void load(entry.path)}>
              <Icon name="folder" size={15} />
              <span class="name">{entry.name}</span>
              <Icon name="chevron-right" size={13} />
            </button>
          {/each}
        </div>
      {/if}
      {#if listing?.truncated}
        <p class="truncated">{tr('monitorNew.directoryTruncated')}</p>
      {/if}
    </div>

    <footer>
      <span class="selection-label" title={listing?.path ?? ''}>
        {listing?.path ?? tr('monitorNew.selectedDirectory')}
      </span>
      <div class="actions">
        <button class="button secondary" type="button" onclick={onClose}>{tr('devices.cancel')}</button>
        <button class="button primary" type="button" disabled={!canPick} onclick={() => listing && onPick(listing.path)}>
          <Icon name="check" size={14} />
          {tr('monitorNew.useDirectory')}
        </button>
      </div>
    </footer>
  </div>
</div>

<style>
  .backdrop { position: fixed; inset: 0; z-index: 1100; display: grid; place-items: center; padding: 20px; background: var(--bg-modal-backdrop); backdrop-filter: var(--blur-modal); }
  .dialog { display: flex; flex-direction: column; width: min(620px, 94vw); max-height: min(760px, 86vh); overflow: hidden; border: 1px solid var(--bd-default); border-radius: var(--rad-xl); background: var(--bg-dialog); box-shadow: var(--sh-modal); color: var(--fg-primary); font: var(--fs-md) var(--font-ui); }
  header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px 18px; border-bottom: 1px solid var(--bd-default); }
  .title { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .title > div { min-width: 0; }
  .title .icon { display: grid; place-items: center; width: 30px; height: 30px; flex: none; border-radius: var(--rad-sm); background: var(--bg-input); color: var(--fg-secondary); }
  h2 { margin: 0; font-size: var(--fs-lg); font-weight: 600; }
  header p { margin: 3px 0 0; overflow: hidden; color: var(--fg-tertiary); font-size: var(--fs-xs); text-overflow: ellipsis; white-space: nowrap; }
  .path-row { display: flex; align-items: center; gap: 6px; padding: 12px 18px; border-bottom: 1px solid var(--bd-default); }
  input { min-width: 0; height: 34px; flex: 1; padding: 0 10px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-input); color: var(--fg-primary); font: var(--fs-sm) var(--font-mono); outline: none; }
  input:focus { border-color: var(--bd-focus); }
  .summary { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 9px 18px; border-bottom: 1px solid var(--bd-default); background: var(--bg-input); }
  .current { min-width: 0; overflow: hidden; color: var(--fg-secondary); font: var(--fs-xs) var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
  .count { flex: none; color: var(--fg-tertiary); font-size: var(--fs-xs); }
  .body { min-height: 220px; flex: 1; overflow-y: auto; padding: 8px; }
  .entries { display: grid; gap: 2px; }
  .entry { display: grid; grid-template-columns: 18px minmax(0, 1fr) 14px; align-items: center; gap: 8px; width: 100%; min-height: 34px; padding: 6px 10px; border: 1px solid transparent; border-radius: var(--rad-sm); background: transparent; color: var(--fg-primary); font: var(--fs-sm) var(--font-ui); text-align: left; cursor: pointer; }
  .entry:hover, .entry:focus-visible { border-color: var(--bd-default); background: var(--bg-hover); outline: none; }
  .name { min-width: 0; overflow: hidden; font-family: var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
  .state { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 200px; padding: 20px; color: var(--fg-tertiary); font-size: var(--fs-sm); text-align: center; }
  .state.error { flex-direction: column; color: var(--st-err); }
  .truncated { margin: 8px 10px; color: var(--fg-tertiary); font-size: var(--fs-xs); }
  footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 18px; border-top: 1px solid var(--bd-default); }
  .selection-label { min-width: 0; overflow: hidden; color: var(--fg-tertiary); font: var(--fs-xs) var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
  .actions { display: flex; flex: none; gap: 8px; }
  .button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; padding: 0 12px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); font: var(--fs-sm) var(--font-ui); cursor: pointer; }
  .button.secondary { background: transparent; color: var(--fg-secondary); }
  .button.secondary:hover:not(:disabled) { background: var(--bg-hover); color: var(--fg-primary); }
  .button.primary { border-color: var(--acc); background: var(--action); color: var(--fg-on-accent); }
  .button:disabled { opacity: .45; cursor: default; }
  .icon-button { display: grid; place-items: center; width: 32px; height: 32px; flex: none; padding: 0; border: 0; border-radius: var(--rad-sm); background: transparent; color: var(--fg-secondary); cursor: pointer; }
  .icon-button.bordered { border: 1px solid var(--bd-default); }
  .icon-button:hover:not(:disabled), .icon-button.active { background: var(--bg-hover); color: var(--fg-primary); }
  .icon-button:disabled { opacity: .4; cursor: default; }
  .spinner { width: 13px; height: 13px; border: 2px solid color-mix(in srgb, currentColor 28%, transparent); border-top-color: currentColor; border-radius: 50%; animation: spin .7s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
