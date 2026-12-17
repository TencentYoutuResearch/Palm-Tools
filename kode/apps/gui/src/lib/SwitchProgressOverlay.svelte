<script lang="ts">
  /**
   * Covers the session area while a mode switch moves conversations between
   * the terminal and an extension view, so the user sees what is happening
   * instead of disappearing tabs. The first switch into a view also installs that
   * view's runtime; its own progress shows under the `start` step.
   */
  import Icon from './Icon.svelte'
  import { onMount } from 'svelte'
  import { extensionProgress } from './extensions'
  import type { SwitchProgress, SwitchStep } from './runtime_switch'
  import { currentLocale, t } from './i18n'

  let { progress, launch = false }: {
    progress: SwitchProgress
    launch?: boolean
  } = $props()
  const name = $derived(progress.viewTitle.toLowerCase() === 'dsh' ? 'DSH' : progress.viewTitle)

  const tr = (key: string, params?: Record<string, string | number>) => {
    void $currentLocale
    return t(key, params)
  }

  const labels: Record<SwitchStep, string> = {
    discover: 'extensions.progress.discover',
    start: 'extensions.progress.start',
    connect: 'extensions.progress.connect',
    sync: 'extensions.progress.sync',
    ready: 'extensions.progress.ready',
    stop: 'extensions.progress.stop',
    import: 'extensions.progress.import',
    open: 'extensions.progress.open',
    resume: 'extensions.progress.resume',
  }

  const currentIndex = $derived(progress.steps.indexOf(progress.current))
  const startup = $derived(progress.current === 'start' && progress.extension ? $extensionProgress[progress.extension] : undefined)
  const startupPercent = $derived(startup?.percent == null ? null : Math.max(0, Math.min(100, startup.percent)))
  // Determinate only when something is measurable: a download, or how many
  // conversations have moved. Otherwise the bar runs indeterminate.
  const barPercent = $derived(
    progress.current === 'start'
      ? startupPercent
      : progress.count && progress.count.total > 0
        ? (progress.count.current / progress.count.total) * 100
        : null,
  )

  // Installs can sit on one step for minutes; a ticking clock shows it is alive.
  const startedAt = Date.now()
  let now = $state(startedAt)
  let stepStartedAt = $state(startedAt)
  const stage = $derived(`${progress.current}/${startup?.step ?? 0}`)
  $effect(() => {
    void stage
    stepStartedAt = Date.now()
  })
  onMount(() => {
    const timer = setInterval(() => { now = Date.now() }, 1000)
    return () => clearInterval(timer)
  })
  function duration(ms: number) {
    const seconds = Math.max(0, Math.floor(ms / 1000))
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  }
  const heading = $derived(progress.to === 'view'
    ? tr(launch ? 'extensions.progress.launch' : 'extensions.progress.toView', { name })
    : tr('extensions.progress.toTui'))
</script>

<div class="switch-overlay" role="status" aria-live="polite">
  <div class="card">
    <div class="head">
      <Icon name={progress.to === 'view' ? 'message-square' : 'terminal'} size={16} />
      <span>{heading}</span>
      <small class="count" aria-live="off">
        {#if progress.count}{progress.count.current}/{progress.count.total} · {/if}{duration(now - startedAt)}
      </small>
    </div>
    <div
      class="bar"
      class:indeterminate={barPercent == null}
      role="progressbar"
      aria-label={heading}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={barPercent == null ? undefined : Math.round(barPercent)}
    >
      <span style:width={barPercent == null ? undefined : `${barPercent}%`}></span>
    </div>
    {#if progress.title}<p class="session">{progress.title}</p>{/if}
    <ol>
      {#each progress.steps as step, index (step)}
        <li class:done={index < currentIndex} class:current={index === currentIndex}>
          <span class="mark" aria-hidden="true">
            {#if index < currentIndex}
              <Icon name="check" size={12} />
            {:else if index === currentIndex}
              <span class="spinner"></span>
            {/if}
          </span>
          <span class="label">
            {tr(labels[step], { name })}
            {#if step === 'start' && index === currentIndex && startup}
              <small class="detail">
                {#if startup.step && startup.total}<b>{startup.step}/{startup.total}</b>{/if}
                {startup.message}
                {#if startupPercent != null} · {Math.round(startupPercent)}%{/if}
              </small>
            {/if}
            {#if index === currentIndex && now - stepStartedAt >= 5000}
              <small aria-live="off">{tr('extensions.progress.duration', { time: duration(now - stepStartedAt) })}</small>
            {/if}
          </span>
        </li>
      {/each}
    </ol>
  </div>
</div>

<style>
  .switch-overlay {
    position: absolute;
    inset: 0;
    z-index: 4;
    display: grid;
    place-items: center;
    background: color-mix(in srgb, var(--bg-base) 82%, transparent);
    backdrop-filter: blur(2px);
  }
  .card {
    width: min(420px, calc(100% - 48px));
    box-sizing: border-box;
    padding: var(--sp-4);
    border: 1px solid var(--bd-muted);
    border-radius: var(--rad-lg);
    background: var(--bg-elevated);
    box-shadow: var(--sh-md);
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    color: var(--fg-primary);
    font-size: var(--fs-md);
    font-weight: var(--fw-semi);
  }
  .count {
    margin-left: auto;
    white-space: nowrap;
    color: var(--fg-tertiary);
    font-size: var(--fs-xs);
    font-weight: var(--fw-med);
    font-variant-numeric: tabular-nums;
  }
  .bar {
    position: relative;
    height: 4px;
    margin-top: var(--sp-3);
    border-radius: 2px;
    background: var(--bd-muted);
    overflow: hidden;
  }
  .bar span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--acc);
    transition: width 0.25s ease;
  }
  .bar.indeterminate span {
    position: absolute;
    width: 30%;
    animation: slide 1.2s ease-in-out infinite;
  }
  @keyframes slide {
    from {
      left: -30%;
    }
    to {
      left: 100%;
    }
  }
  .bar + ol,
  .bar + .session {
    margin-top: var(--sp-3);
  }
  .session {
    margin: 4px 0 var(--sp-3);
    color: var(--fg-tertiary);
    font-size: var(--fs-sm);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  li {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    color: var(--fg-tertiary);
    font-size: var(--fs-sm);
  }
  li.done {
    color: var(--fg-secondary);
  }
  li.current {
    color: var(--fg-primary);
  }
  .mark {
    flex: none;
    display: grid;
    place-items: center;
    width: 16px;
    height: 18px;
    color: var(--st-ok);
  }
  .mark:empty::before {
    content: '';
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--bd-strong);
  }
  .label {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  small {
    color: var(--fg-tertiary);
    font-size: var(--fs-xs);
  }
  .detail {
    color: var(--fg-secondary);
    font-size: var(--fs-sm);
    line-height: 1.55;
    overflow-wrap: anywhere;
  }
  .detail b {
    color: var(--acc);
    margin-right: 4px;
    font-weight: var(--fw-med);
    font-variant-numeric: tabular-nums;
  }
  .spinner {
    width: 12px;
    height: 12px;
    border: 1.5px solid var(--bd-default);
    border-top-color: var(--acc);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner, .bar.indeterminate span { animation: none; }
    .bar span { transition: none; }
  }
</style>
