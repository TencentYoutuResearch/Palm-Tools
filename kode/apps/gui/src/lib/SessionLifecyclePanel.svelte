<script lang="ts">
  /**
   * Read-only view of the shared lifecycle decision core. The GET action answers
   * { settings, policy, plan, tree } with a dry-run plan, so opening or
   * refreshing this panel never mutates anything. The only write is the
   * explicit "apply archive" button: it POSTs { apply: true } and never sends
   * `purge`; removing records requires a separate explicit parameter.
   */
  import { onMount } from 'svelte'
  import { invoke } from './host_bridge.ts'
  import { currentLocale, t } from './i18n'

  type TreeNode = {
    id?: string
    title?: string
    state?: string
    online?: boolean
    updated_at?: number
    children?: TreeNode[]
  }
  type TreeView = {
    roots?: TreeNode[]
    archived?: TreeNode[]
    folded_children?: number
    total?: number
  }
  type Snapshot = {
    settings?: Record<string, unknown>
    policy?: Record<string, unknown>
    plan?: { mode?: string; counts?: Record<string, unknown>; actions?: unknown[] }
    tree?: TreeView
  }
  const STATES = ['active', 'idle', 'done', 'archived', 'purged']
  const CATEGORIES = [
    'protected', 'cascade', 'worktree', 'idle_release',
    'purge', 'purge_eligible', 'queued', 'duplicate_gui',
  ]

  let tr = $derived.by(() => {
    void $currentLocale
    return (key: string, params?: Parameters<typeof t>[1]) => t(key, params)
  })
  let snapshot = $state<Snapshot | null>(null)
  let loading = $state(false)
  let busy = $state(false)
  let error = $state('')
  let notice = $state('')
  let expanded: Record<string, boolean> = $state({})

  let tree = $derived(snapshot?.tree ?? null)
  let roots = $derived(tree?.roots ?? [])
  let archived = $derived(tree?.archived ?? [])
  let total = $derived(tree?.total ?? 0)
  let folded = $derived(tree?.folded_children ?? 0)
  let counts = $derived(
    Object.entries(snapshot?.plan?.counts ?? {})
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
      .sort(([a], [b]) => a.localeCompare(b)),
  )

  function asSnapshot(value: unknown): Snapshot {
    return value && typeof value === 'object' ? (value as Snapshot) : {}
  }
  function nodeLabel(node: TreeNode): string {
    return node.title?.trim() || node.id || '—'
  }
  function nodeKey(node: TreeNode): string {
    return node.id || node.title || ''
  }
  function stateLabel(state?: string): string {
    return state && STATES.includes(state) ? tr(`settings.lifecycle.state.${state}`) : (state ?? '—')
  }
  function categoryLabel(category: string): string {
    return CATEGORIES.includes(category)
      ? tr(`settings.lifecycle.category.${category}`)
      : tr('settings.lifecycle.category.unknown', { category })
  }
  function categoryDescription(category: string): string {
    return CATEGORIES.includes(category)
      ? tr(`settings.lifecycle.category.${category}Description`)
      : tr('settings.lifecycle.category.unknownDescription')
  }
  function toggleChildren(id: string) {
    expanded[id] = !expanded[id]
  }
  async function refresh() {
    loading = true; error = ''
    try {
      // GET preview only: the dry-run branch does not write any lifecycle data.
      snapshot = asSnapshot(await invoke<unknown>('integration_action', { action: 'session_lifecycle' }))
    } catch (e) { error = String(e) }
    finally { loading = false }
  }
  async function applyArchive() {
    if (busy) return
    busy = true; error = ''; notice = ''
    try {
      // Default execution archives/releases, never deletes: no purge parameter.
      await invoke<unknown>('integration_action', {
        action: 'session_lifecycle_prune',
        payload: { apply: true },
      })
      notice = tr('settings.lifecycle.applied')
      await refresh()
    } catch (e) { error = String(e) }
    finally { busy = false }
  }
  onMount(() => { void refresh() })
</script>

<section aria-busy={loading || busy}>
  <h2>{tr('settings.lifecycle.title')}</h2>
  <p class="description">{tr('settings.lifecycle.description')}</p>
  <div class="actions">
    <button type="button" disabled={loading || busy} onclick={() => void refresh()}>{tr('settings.lifecycle.refresh')}</button>
    <button class="primary" type="button" disabled={loading || busy || !snapshot} title={tr('settings.lifecycle.applyFull')} onclick={() => void applyArchive()}>
      {busy ? tr('settings.lifecycle.applying') : tr('settings.lifecycle.apply')}
    </button>
  </div>
  {#if loading && !snapshot}
    <p class="status" role="status">{tr('settings.lifecycle.loading')}</p>
  {/if}
  {#if error}
    <p class="error" role="alert">{error}</p>
    <button class="retry" type="button" disabled={loading || busy} onclick={() => void refresh()}>{tr('settings.lifecycle.retry')}</button>
  {/if}
  {#if notice}
    <p class="status" role="status">{notice}</p>
  {/if}
  {#if snapshot}
    <p class="meta">{tr('settings.lifecycle.total', { count: total })} · {tr('settings.lifecycle.children', { count: folded })}</p>
    <div class="columns">
      <div class="column">
        <h3>{tr('settings.lifecycle.treeTitle')}</h3>
        {#if roots.length}
          <ul class="tree">
            {#each roots as node, index (index)}
              {@const kids = node.children ?? []}
              {@const key = nodeKey(node)}
              <li>
                <div class="node">
                  {#if kids.length}
                    <button
                      class="disclosure"
                      type="button"
                      aria-expanded={Boolean(expanded[key])}
                      aria-label={expanded[key] ? tr('settings.lifecycle.collapse') : tr('settings.lifecycle.expand')}
                      onclick={() => toggleChildren(key)}
                    >{expanded[key] ? '−' : '+'}</button>
                  {:else}
                    <span class="disclosure spacer"></span>
                  {/if}
                  <span class="node-title">{nodeLabel(node)}</span>
                  <span class="tag">{stateLabel(node.state)}</span>
                  <span class="tag dim">{node.online ? tr('settings.lifecycle.online') : tr('settings.lifecycle.offline')}</span>
                </div>
                {#if kids.length && expanded[key]}
                  <ul class="children">
                    {#each kids as child, childIndex (childIndex)}
                      <li>
                        <span class="node-title">{nodeLabel(child)}</span>
                        <span class="tag">{stateLabel(child.state)}</span>
                        <span class="tag dim">{child.online ? tr('settings.lifecycle.online') : tr('settings.lifecycle.offline')}</span>
                      </li>
                    {/each}
                  </ul>
                {:else if kids.length}
                  <p class="child-count">{tr('settings.lifecycle.children', { count: kids.length })}</p>
                {/if}
              </li>
            {/each}
          </ul>
        {:else}
          <p class="empty">{tr('settings.lifecycle.emptyTree')}</p>
        {/if}
      </div>
      <div class="column">
        <h3>{tr('settings.lifecycle.archivedTitle')}</h3>
        {#if archived.length}
          <ul class="tree">
            {#each archived as node, index (index)}
              <li>
                <div class="node">
                  <span class="node-title">{nodeLabel(node)}</span>
                  <span class="tag">{stateLabel(node.state)}</span>
                </div>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="empty">{tr('settings.lifecycle.emptyArchived')}</p>
        {/if}
      </div>
    </div>
    <div class="plan">
      <h3>{tr('settings.lifecycle.dryRunTitle')}</h3>
      <p class="hint">{tr('settings.lifecycle.dryRunHint')}</p>
      {#if counts.length}
        <ul class="counts">
          {#each counts as [category, count] (category)}
            <li>
              <div>
                <strong>{categoryLabel(category)}</strong>
                <span class="hint">{categoryDescription(category)}</span>
              </div>
              <span class="count">{tr('settings.lifecycle.count', { count })}</span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty">{tr('settings.lifecycle.emptyPlan')}</p>
      {/if}
    </div>
    <p class="hint purge">{tr('settings.lifecycle.purgeHint')}</p>
  {/if}
</section>

<style>
  section { max-width: 680px; }
  h2 { margin: 0 0 8px; font-size: 18px; color: var(--fg-primary); }
  h3 { margin: 0 0 12px; font-size: 14px; font-weight: var(--fw-med, 500); color: var(--fg-primary); }
  p { color: var(--fg-secondary); line-height: 1.6; }
  .description { margin: 0 0 18px; font-size: 13px; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 16px; }
  button { padding: 8px 13px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-elevated); color: var(--fg-primary); font: inherit; font-size: 13px; cursor: pointer; }
  button.primary { border-color: var(--acc); color: var(--acc); }
  button:disabled { opacity: .5; cursor: default; }
  button:hover:not(:disabled) { background: color-mix(in srgb, var(--acc) 10%, var(--bg-elevated)); }
  button:focus-visible { outline: 2px solid var(--acc); outline-offset: 3px; }
  .status { font-size: var(--fs-sm); }
  .error { font-size: var(--fs-sm); color: var(--st-err); overflow-wrap: anywhere; }
  .retry { margin-top: 6px; }
  .meta { font-size: 12px; color: var(--fg-tertiary); margin: 0 0 14px; }
  .columns { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr); gap: 14px; }
  .column { min-width: 0; padding: 14px; border: 1px solid var(--bd-default); border-radius: var(--rad-md); background: var(--bg-elevated); }
  .tree, .children, .counts { list-style: none; margin: 0; padding: 0; }
  .tree li { font-size: 13px; }
  .node { display: flex; align-items: center; gap: 7px; padding: 4px 0; min-width: 0; }
  .node-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg-primary); }
  .disclosure { flex: none; width: 20px; height: 20px; padding: 0; line-height: 1; font-size: 13px; }
  .disclosure.spacer { display: inline-block; }
  .tag { flex: none; font-size: 11px; color: var(--acc); background: var(--acc-soft); border-radius: 999px; padding: 1px 7px; }
  .tag.dim { color: var(--fg-tertiary); background: var(--bg-chip); }
  .children { margin: 0 0 4px 27px; }
  .children li { display: flex; align-items: center; gap: 7px; padding: 3px 0; }
  .child-count { margin: 0 0 4px 27px; font-size: 11px; color: var(--fg-tertiary); }
  .empty { font-size: 13px; color: var(--fg-tertiary); }
  .plan { margin-top: 22px; }
  .plan .hint { margin: 0 0 12px; }
  .hint { display: block; margin-top: 6px; font-size: 12px; color: var(--fg-tertiary); line-height: 1.6; }
  .purge { margin-top: 18px; }
  .counts { display: flex; flex-direction: column; gap: 8px; }
  .counts li { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 9px 12px; border: 1px solid var(--bd-muted); border-radius: var(--rad-md); }
  .counts li > div { min-width: 0; }
  .counts strong { display: block; font-weight: var(--fw-med, 500); font-size: 13px; color: var(--fg-primary); }
  .counts .hint { margin-top: 2px; }
  .count { flex: none; font-size: 12px; color: var(--fg-secondary); }
  @media (max-width: 620px) {
    .columns { grid-template-columns: minmax(0, 1fr); }
  }
</style>
