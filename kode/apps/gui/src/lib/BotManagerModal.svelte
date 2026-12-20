<script lang="ts">
  import { onMount } from 'svelte'
  import { ipc, type BackendInfo, type BotChange, type BotRecord, type BotRoster } from './ipc'
  import { currentLocale, t } from './i18n'

  let { backends, onChange, onClose }: {
    backends: BackendInfo[]
    onChange: (roster: BotRoster) => void
    onClose: () => void
  } = $props()

  const tr = $derived.by(() => { void $currentLocale; return t })
  let dialog: HTMLDialogElement
  let bots = $state<BotRecord[]>([])
  let draft = $state<BotRecord | null>(null)
  let busy = $state(true)
  let error = $state('')
  let confirmingDelete = $state(false)

  const inferred = $derived(draft?.auto_workspace_binding === false ? [] : (draft?.inferred_workspaces ?? []).filter(row =>
    !draft?.workspaces?.includes(row.path) && !draft?.dismissed_workspaces?.includes(row.path) && draft?.default_cwd !== row.path))
  const inferredScope = $derived(inferred.length === 1 && !draft?.default_cwd && !draft?.workspaces?.length &&
    !draft?.memory?.defaultScope ? inferred[0]?.project_scope?.replace(/^project:/, '') : undefined)

  function retainWorkspace(path: string, ignore: boolean) {
    if (!draft) return
    if (ignore) draft.dismissed_workspaces = [...(draft.dismissed_workspaces ?? []), path]
    else draft.workspaces = [...(draft.workspaces ?? []), path]
  }

  onMount(() => {
    dialog.showModal()
    void ipc.listBots().then((roster) => (bots = roster.bots))
      .catch((reason) => (error = String(reason))).finally(() => (busy = false))
  })

  function edit(bot?: BotRecord) {
    draft = bot ? { ...bot } : { id: '', name: '', backend_key: backends[0]?.key ?? '', persona: '' }
    confirmingDelete = false
    error = ''
  }

  async function mutate(change: BotChange) {
    busy = true
    error = ''
    try {
      const roster = await ipc.mutateBots(change)
      bots = roster.bots
      onChange(roster)
      draft = null
      confirmingDelete = false
    } catch (reason) {
      error = String(reason)
    } finally {
      busy = false
    }
  }

  function save(event: SubmitEvent) {
    event.preventDefault()
    if (!draft || busy) return
    const { inferred_workspaces, inferred_project_scopes, notification_unread, avatar_image, ...stored } = draft
    void mutate({ action: 'upsert', bot: {
      ...stored,
      name: draft.name.trim(),
      model: draft.model?.trim() || null,
      default_cwd: draft.default_cwd?.trim() || null,
    } })
  }
</script>

<dialog bind:this={dialog} onclose={onClose} aria-labelledby="bot-manager-title">
  <header>
    <h2 id="bot-manager-title">{tr('desktopBots.manage')}</h2>
    <button type="button" onclick={onClose}>{tr('desktopBots.close')}</button>
  </header>
  <div class="layout">
    <nav aria-label={tr('desktopBots.manage')}>
      <button type="button" disabled={busy} onclick={() => edit()}>{tr('desktopBots.create')}</button>
      {#each bots as bot (bot.id)}
        <button type="button" disabled={busy} aria-pressed={draft?.id === bot.id} onclick={() => edit(bot)}>{bot.name}</button>
      {/each}
    </nav>
    {#if draft}
      <form onsubmit={save}>
        <fieldset disabled={busy}>
          <label>{tr('desktopBots.name')}<input required bind:value={draft.name} /></label>
          <label>{tr('desktopBots.backend')}
            <select required bind:value={draft.backend_key}>
              <option value="" disabled>{tr('desktopBots.backend')}</option>
              {#if draft.backend_key && !backends.some((backend) => backend.key === draft?.backend_key)}
                <option value={draft.backend_key}>{draft.backend_key}</option>
              {/if}
              {#each backends as backend (backend.key)}
                <option value={backend.key}>{backend.name ?? backend.key}</option>
              {/each}
            </select>
          </label>
          <label>{tr('desktopBots.model')}<input bind:value={draft.model} /></label>
          <label>{tr('desktopBots.cwd')}<input bind:value={draft.default_cwd} /></label>
          {#if draft.workspaces?.length}
            <ul aria-label={tr('desktopBots.workspaces')}>
              {#each draft.workspaces as path (path)}<li>{path}</li>{/each}
            </ul>
          {/if}
          <label class="binding-toggle">
            <input type="checkbox" checked={draft.auto_workspace_binding !== false}
              onchange={(event) => { if (draft) draft.auto_workspace_binding = event.currentTarget.checked }} />
            {tr('desktopBots.autoWorkspace')}
          </label>
          {#if inferred.length}
            <fieldset class="inferred">
              <legend>{tr('desktopBots.inferredWorkspaces')}</legend>
              {#each inferred as row (row.path)}
                <div class="inferred-row">
                  <span>{row.path}</span>
                  <button type="button" disabled={(draft.workspaces?.length ?? 0) >= 32} onclick={() => retainWorkspace(row.path, false)}>{tr('desktopBots.pinWorkspace')}</button>
                  <button type="button" disabled={(draft.dismissed_workspaces?.length ?? 0) >= 32} onclick={() => retainWorkspace(row.path, true)}>{tr('desktopBots.dismissWorkspace')}</button>
                </div>
              {/each}
              {#if inferredScope}<small>{tr('desktopBots.inferredMemory', { scope: inferredScope })}</small>{/if}
            </fieldset>
          {/if}
          <label>{tr('desktopBots.persona')}<textarea rows="4" bind:value={draft.persona}></textarea></label>
          <footer>
            <button type="submit">{tr('desktopBots.save')}</button>
            {#if draft.id}
              {#if confirmingDelete}
                <button type="button" class="danger" onclick={() => draft && void mutate({ action: 'delete', id: draft.id })}>{tr('desktopBots.confirmDelete')}</button>
              {:else}
                <button type="button" class="danger" onclick={() => (confirmingDelete = true)}>{tr('desktopBots.delete')}</button>
              {/if}
            {/if}
          </footer>
        </fieldset>
      </form>
    {/if}
  </div>
  {#if error}<p role="alert" class="danger">{error}</p>{/if}
</dialog>

<style>
  dialog { width: min(660px, 90vw); max-height: 80vh; overflow-y: auto; color: var(--fg, #ddd); background: var(--bg, #242424); border: 1px solid var(--border-subtle, #484848); border-radius: 12px; padding: 20px; }
  dialog::backdrop { background: #0008; }
  header, footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  h2 { margin: 0; font-size: 17px; }
  .layout { display: grid; grid-template-columns: minmax(100px, 1fr) minmax(0, 3fr); gap: 18px; margin-top: 18px; }
  nav, fieldset, label { display: grid; align-content: start; gap: 8px; }
  fieldset { border: 0; padding: 0; margin: 0; min-width: 0; gap: 12px; }
  button, input, select, textarea { font: inherit; color: inherit; background: var(--surface, #303030); border: 1px solid var(--border-subtle, #515151); border-radius: 5px; padding: 6px 8px; }
  button { cursor: pointer; }
  button[aria-pressed="true"] { background: var(--surface-active, #454545); }
  .binding-toggle { display: flex; align-items: center; }
  .inferred { border: 1px dashed var(--border-subtle, #515151); border-radius: 5px; padding: 8px; }
  .inferred-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .inferred-row span { flex: 1 1 100%; overflow-wrap: anywhere; }
  .danger { color: var(--error, #ff8989); }
</style>
