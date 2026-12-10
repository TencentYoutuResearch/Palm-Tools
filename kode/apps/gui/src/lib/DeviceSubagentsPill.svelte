<script lang="ts">
  /**
   * Child sessions and CLI subagents of a session, above its composer:
   * one unified pill and panel that clearly distinguishes Kode child sessions
   * (`子会话`) from CLI-provided in-process subagents (`Subagent`).
   */
  import Icon from './Icon.svelte'
  import { currentLocale, t } from './i18n'
  import { renderMessageMarkdown } from './device_message_markdown'
  import {
    entryElapsed,
    isActiveEntry,
    type ChildSession,
    type SubagentEntry,
    type SubagentRecord,
    childSessionsOf,
    subagentEntries,
    visibleChildSessions,
  } from './subagents'

  type Props = {
    session: { id: number; subagents?: SubagentRecord[] | null }
    sessions?: ChildSession[]
    /** Used when the session DTO carries no `subagents` (local ACP sessions). */
    subagents?: SubagentRecord[]
    onOpenSession?: (id: number) => void
  }
  let { session, sessions = [], subagents, onOpenSession }: Props = $props()
  let tr = $derived.by(() => {
    void $currentLocale
    return t
  })

  let open = $state(false)
  let selected = $state<SubagentEntry | null>(null)
  let now = $state(Date.now())
  let entries = $derived(subagentEntries(visibleChildSessions(childSessionsOf(session, sessions)), subagents ?? session.subagents ?? []))
  let sessionEntries = $derived(entries.filter((entry) => entry.type === 'session'))
  let cliSubagentEntries = $derived(entries.filter((entry) => entry.type === 'subagent'))
  let runningSessions = $derived(sessionEntries.filter(isActiveEntry).length)
  let runningSubagents = $derived(cliSubagentEntries.filter(isActiveEntry).length)
  let running = $derived(runningSessions + runningSubagents)
  let mixed = $derived(sessionEntries.length > 0 && cliSubagentEntries.length > 0)
  let groups = $derived(
    mixed
      ? [
          { key: 'sessions', label: tr('devices.childSessions.list'), rows: sessionEntries },
          { key: 'subagents', label: tr('devices.subagents.list'), rows: cliSubagentEntries },
        ]
      : [
          { key: 'active', label: tr('devices.subagents.active'), rows: entries.filter(isActiveEntry) },
          { key: 'done', label: tr('devices.subagents.status.completed'), rows: entries.filter((entry) => !isActiveEntry(entry)) },
        ].filter((group) => group.rows.length > 0),
  )
  let sessionPillLabel = $derived(
    runningSessions
      ? tr('devices.childSessions.runningCount', { running: runningSessions, count: sessionEntries.length })
      : tr('devices.childSessions.count', { count: sessionEntries.length }),
  )
  let sessionShortLabel = $derived(
    runningSessions
      ? tr('devices.childSessions.shortRunningCount', { running: runningSessions, count: sessionEntries.length })
      : tr('devices.childSessions.shortCount', { count: sessionEntries.length }),
  )
  let subagentPillLabel = $derived(
    runningSubagents
      ? tr('devices.subagents.runningCount', { running: runningSubagents, count: cliSubagentEntries.length })
      : tr('devices.subagents.count', { count: cliSubagentEntries.length }),
  )
  let subagentShortLabel = $derived(
    runningSubagents
      ? tr('devices.subagents.shortRunningCount', { running: runningSubagents, count: cliSubagentEntries.length })
      : tr('devices.subagents.shortCount', { count: cliSubagentEntries.length }),
  )
  let pillLabel = $derived(
    [sessionEntries.length ? sessionPillLabel : '', cliSubagentEntries.length ? subagentPillLabel : '']
      .filter(Boolean)
      .join(' · '),
  )
  let shortLabel = $derived(
    [sessionEntries.length ? sessionShortLabel : '', cliSubagentEntries.length ? subagentShortLabel : '']
      .filter(Boolean)
      .join(' · '),
  )
  let panelLabel = $derived(
    mixed
      ? `${tr('devices.childSessions.list')} · ${tr('devices.subagents.list')}`
      : sessionEntries.length
        ? tr('devices.childSessions.list')
        : tr('devices.subagents.list'),
  )

  $effect(() => {
    if (!open || !running) return
    const timer = setInterval(() => (now = Date.now()), 1000)
    return () => clearInterval(timer)
  })
  $effect(() => {
    // A different session starts collapsed.
    void session.id
    open = false
    selected = null
  })

  function kindLabel(entry: SubagentEntry): string {
    if (entry.type === 'session') {
      const key = ['helper', 'subtask', 'watch'].includes(entry.kind) ? entry.kind : 'helper'
      return tr(`devices.subagents.kind.${key}`)
    }
    const base = tr('devices.subagents.kind.agent')
    return entry.kind && entry.kind !== 'agent' ? `${base} · ${entry.kind}` : base
  }

  function toggle() {
    now = Date.now()
    open = !open
    selected = null
  }

  function choose(entry: SubagentEntry) {
    if (entry.childSessionId != null && onOpenSession) {
      open = false
      onOpenSession(entry.childSessionId)
    } else {
      selected = entry
    }
  }
</script>

{#if entries.length > 0}
  <div class="subagents" class:open>
    {#if open}
      <div class="panel" role="dialog" aria-label={panelLabel}>
        {#if selected}
          <div class="detail">
            <button type="button" class="back" onclick={() => (selected = null)}>
              <Icon name="chevron-right" size={12} />
              <span>{tr('devices.subagents.back')}</span>
            </button>
            <div class="detail-head">
              <strong>{selected.title}</strong>
              <span class="state" data-status={selected.status}>{tr(`devices.subagents.status.${selected.status}`)}</span>
              {#if selected.model}<span class="muted">{selected.model}</span>{/if}
              {#if entryElapsed(selected, now)}<span class="muted">{entryElapsed(selected, now)}</span>{/if}
            </div>
            {#if selected.prompt?.trim()}
              <h4>{tr('devices.subagents.task')}</h4>
              <div class="markdown">{@html renderMessageMarkdown(selected.prompt)}</div>
            {/if}
            <h4>{tr('devices.subagents.output')}</h4>
            {#if selected.output?.trim()}
              <div class="markdown">{@html renderMessageMarkdown(selected.output)}</div>
            {:else}
              <p class="muted">{tr('devices.subagents.noOutput')}</p>
            {/if}
          </div>
        {:else}
          {#each groups as group (group.key)}
            <section>
              <h4>{group.label}</h4>
              {#each group.rows as entry (entry.key)}
                <button type="button" class="row" data-status={entry.status} onclick={() => choose(entry)}>
                  <span class="kind-icon" aria-hidden="true">
                    <Icon name={entry.type === 'session' ? 'message-square' : 'users'} size={14} />
                  </span>
                  <span class="text">
                    <strong>{entry.title}</strong>
                    <small>{kindLabel(entry)} · {tr(`devices.subagents.status.${entry.status}`)}</small>
                  </span>
                  <span class="time">{entryElapsed(entry, now)}</span>
                  {#if isActiveEntry(entry)}
                    <span class="spinner" aria-hidden="true"></span>
                  {:else if entry.status === 'failed'}
                    <Icon name="alert-triangle" size={13} />
                  {:else}
                    <Icon name="check" size={13} />
                  {/if}
                  <Icon name="chevron-right" size={13} />
                </button>
              {/each}
            </section>
          {/each}
        {/if}
      </div>
    {/if}
    <button type="button" class="pill" class:active={open} aria-expanded={open} aria-label={pillLabel} title={pillLabel} onclick={toggle}>
      <Icon name={cliSubagentEntries.length === 0 ? 'message-square' : 'users'} size={13} />
      <span>{shortLabel}</span>
      {#if running}<span class="live" aria-hidden="true"></span>{/if}
    </button>
  </div>
{/if}

<style>
  .subagents { position: relative; display: flex; justify-content: center; padding: 6px 20px 0; }
  .pill { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 12px; border: 1px solid var(--bd-default); border-radius: 999px; background: var(--bg-card); color: var(--fg-primary); font: var(--fs-xs) var(--font-ui); font-variant-numeric: tabular-nums; cursor: pointer; box-shadow: 0 2px 8px rgb(0 0 0 / 10%); }
  .pill:hover, .pill.active { border-color: var(--acc-soft); }
  .live { width: 6px; height: 6px; border-radius: 50%; background: var(--st-busy); animation: pulse 1.4s ease-in-out infinite; }
  .panel { position: absolute; bottom: calc(100% + 2px); left: 50%; z-index: 5; box-sizing: border-box; width: min(520px, calc(100% - 40px)); max-height: min(380px, 55vh); overflow: auto; padding: 8px; border: 1px solid var(--bd-default); border-radius: var(--rad-lg); background: var(--bg-card); box-shadow: 0 10px 28px rgb(0 0 0 / 18%); transform: translateX(-50%); }
  h4 { margin: 6px 8px 4px; color: var(--fg-tertiary); font-size: var(--fs-xs); font-weight: 500; }
  .row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto auto; align-items: center; gap: 10px; width: 100%; padding: 8px; border: 0; border-radius: var(--rad-md); background: none; color: var(--fg-primary); font: var(--fs-sm) var(--font-ui); text-align: left; cursor: pointer; }
  .row:hover { background: var(--bg-chip); }
  .kind-icon { display: grid; place-items: center; width: 26px; height: 26px; border-radius: var(--rad-sm); background: var(--bg-chip); color: var(--acc-default, var(--fg-secondary)); }
  .row[data-status='failed'] .kind-icon { color: var(--st-err, var(--st-warn)); }
  .text { display: grid; min-width: 0; }
  .text strong { overflow: hidden; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
  .text small, .time, .muted { color: var(--fg-tertiary); font-size: var(--fs-xs); }
  .time { font-variant-numeric: tabular-nums; }
  .spinner { width: 11px; height: 11px; border: 1.5px solid var(--bd-default); border-top-color: var(--st-busy); border-radius: 50%; animation: spin 850ms linear infinite; }
  .detail { display: grid; gap: 6px; padding: 4px 8px 8px; }
  .back { display: inline-flex; align-items: center; gap: 4px; justify-self: start; padding: 2px 4px; border: 0; background: none; color: var(--fg-secondary); font: var(--fs-xs) var(--font-ui); cursor: pointer; }
  .back :global(svg) { transform: rotate(180deg); }
  .detail-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
  .state { padding: 1px 8px; border-radius: 999px; background: var(--bg-chip); font-size: var(--fs-xs); }
  .state[data-status='working'] { color: var(--st-busy); }
  .state[data-status='completed'] { color: var(--st-ok); }
  .state[data-status='failed'] { color: var(--st-err, var(--st-warn)); }
  .detail h4 { margin: 4px 0 0; }
  .markdown { overflow-wrap: anywhere; font-size: var(--fs-sm); user-select: text; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes pulse { 50% { opacity: .35; } }
  @media (prefers-reduced-motion: reduce) { .spinner, .live { animation: none; } }
</style>
