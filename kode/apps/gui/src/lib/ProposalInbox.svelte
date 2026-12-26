<script lang="ts">
  import { onMount } from 'svelte'
  import { invoke } from './host_bridge'
  import { currentLocale } from './i18n'
  import { holdOverlay } from './overlay_guard'
  import type { BotRecord } from './ipc'

  type Evidence = { ref: string; summary: string }
  type Task = {
    id: string; bot: string; kind: string; status: string; title: string; detail: string
    payload: { proposal?: { category: string; impact: string; risk: string; evidence: Evidence[] } }
  }

  let { bots, onOpenBot, compact }: {
    bots: BotRecord[]; onOpenBot: (bot: BotRecord) => void; compact: boolean
  } = $props()
  let open = $state(false)
  $effect(() => { if (open) return holdOverlay() })
  let tasks = $state<Task[]>([])
  let busy = $state<string | null>(null)
  let error = $state('')
  let waiting = $derived(tasks.filter(task => task.status === 'needs_user'))
  let zh = $derived($currentLocale === 'zh-CN')
  let title = $derived(zh ? '提案 / 待办收件箱' : 'Proposal and task inbox')
  let actions = $derived([
    ['approve_once', zh ? '批准本次' : 'Approve once'],
    ['draft_worktree', zh ? '开草稿' : 'Create draft'],
    ['trust_category_l3', zh ? '放权此类' : 'Trust category'],
    ['ignore_demote', zh ? '忽略降权' : 'Dismiss and lower trust'],
  ])

  function request(payload?: object) {
    return invoke<{ tasks: Task[] }>('integration_action', { action: 'bot_tasks', payload })
  }

  async function refresh() {
    try {
      tasks = (await request()).tasks
    } catch (err) {
      if (open && !error) error = String(err)
    }
  }

  async function review(task: Task, action: string) {
    if (busy) return
    busy = task.id
    error = ''
    try {
      await request(action === 'upsert'
        ? { action, task: { id: task.id, status: 'in_progress' } }
        : { action, id: task.id })
      tasks = tasks.filter(row => row.id !== task.id)
      await refresh()
    } catch (err) {
      error = String(err)
    } finally {
      busy = null
    }
  }

  onMount(() => {
    void refresh()
    const timer = setInterval(() => {
      if (!document.hidden && !busy) void refresh()
    }, 15000)
    return () => clearInterval(timer)
  })
</script>

<svelte:window onkeydown={(event) => { if (event.key === 'Escape' && open) open = false }} />

<button class="inbox-trigger" class:compact type="button" aria-label={title} title={title} aria-expanded={open}
  onclick={() => { open = !open; error = ''; if (open) void refresh() }}>
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M22 12h-6l-2 3h-4l-2-3H2" />
    <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
  </svg>
  {#if !compact}<span>{title}</span>{/if}
  {#if waiting.length}<span class="badge">{waiting.length}</span>{/if}
</button>

{#if open}
  <section class="drawer" aria-label={title}>
    <header><strong>{title}</strong><button type="button" onclick={() => { open = false }} aria-label={zh ? '关闭' : 'Close'}>×</button></header>
    {#if error}<p role="alert">{error}</p>{/if}
    {#if !waiting.length && !error}<p>{zh ? '没有待处理事项' : 'Nothing needs your attention.'}</p>{/if}
    {#each waiting as task (task.id)}
      {@const bot = bots.find(row => row.id === task.bot)}
      {@const proposal = task.payload.proposal}
      <article>
        <strong>{task.title}</strong>
        <small>{bot?.name ?? task.bot}{proposal ? ` · ${proposal.category} · ${proposal.risk}` : ''}</small>
        {#if proposal}
          <p>{proposal.impact}</p>
          <ul>
            {#each proposal.evidence as evidence}
              <li>{evidence.summary} <span>{evidence.ref}</span></li>
            {/each}
          </ul>
          <div class="actions">
            {#each actions as [action, label]}
              <button type="button" disabled={busy !== null} onclick={() => void review(task, action)}>{label}</button>
            {/each}
          </div>
        {:else}
          {#if task.detail}<p>{task.detail}</p>{/if}
          {#if task.kind === 'plan' || task.kind === 'task'}
            <button type="button" disabled={busy !== null} onclick={() => void review(task, task.kind === 'plan' ? 'approve' : 'upsert')}>
              {zh ? '批准' : 'Approve'}
            </button>
          {/if}
        {/if}
        {#if bot}
          <button type="button" onclick={() => { open = false; onOpenBot(bot) }}>{zh ? '进入伙伴工作台' : 'Open partner workspace'}</button>
        {/if}
      </article>
    {/each}
  </section>
{/if}

<style>
  .inbox-trigger { position: relative; display: flex; align-items: center; gap: 10px; min-height: 34px;
    padding: 0 10px; margin: 0 8px; border: 0; border-radius: 8px; background: transparent; color: inherit; }
  .inbox-trigger:hover, .inbox-trigger[aria-expanded="true"] { background: color-mix(in srgb, currentColor 8%, transparent); }
  .inbox-trigger.compact { width: 36px; height: 36px; justify-content: center; padding: 0; }
  .compact .badge { position: absolute; top: 7px; right: 7px; width: 7px; height: 7px;
    padding: 0; font-size: 0; background: var(--accent, #6088ed); box-shadow: 0 0 0 2px var(--bg, Canvas); }
  .badge { margin-inline-start: auto; border-radius: 999px; padding: 0 7px; line-height: 18px;
    background: color-mix(in srgb, var(--accent, #6088ed) 18%, transparent); font-variant-numeric: tabular-nums; }
  .drawer { position: fixed; z-index: 30; top: 52px; left: 8px; width: min(430px, calc(100vw - 16px)); max-height: calc(100vh - 65px); overflow: auto;
    padding: 14px; border: 1px solid var(--border, #777); border-radius: 10px; background: var(--bg, Canvas); color: var(--fg, CanvasText);
    box-shadow: 0 8px 30px #0004; }
  header { display: flex; justify-content: space-between; align-items: center; }
  article { display: grid; gap: 7px; padding: 12px 0; border-bottom: 1px solid var(--border, #777); overflow-wrap: anywhere; }
  article > button { justify-self: start; }
  small, li span { opacity: .75; }
  p, ul { margin: 0; }
  ul { padding-inline-start: 20px; }
  .actions { display: flex; flex-wrap: wrap; gap: 5px; }
</style>
