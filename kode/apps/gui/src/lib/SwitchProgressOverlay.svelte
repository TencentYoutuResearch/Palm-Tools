<script lang="ts">
  /**
   * Covers the session area while a mode switch moves conversations between
   * the terminal and an extension view, so the user sees what is happening
   * instead of disappearing tabs. The first switch into a view also installs that
   * view's runtime; its own progress shows under the `start` step.
   */
  import StartupProgress from './StartupProgress.svelte'
  import { extensionProgress } from './extensions'
  import type { SwitchProgress, SwitchStep } from './runtime_switch'
  import { currentLocale, t } from './i18n'

  let { progress, launch = false, retry }: {
    progress: SwitchProgress
    launch?: boolean
    retry?: () => void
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

  const heading = $derived(progress.to === 'view'
    ? tr(launch ? 'extensions.progress.launch' : 'extensions.progress.toView', { name })
    : tr('extensions.progress.toTui'))
  const fraction = $derived(barPercent == null ? 0.5 : barPercent / 100)
  const percent = $derived(100 * (Math.max(0, currentIndex) + fraction) / Math.max(1, progress.steps.length))
</script>

<div class="switch-overlay">
  <StartupProgress {retry} {percent} detail={startup?.message || (currentIndex <= 0 ? heading : tr(labels[progress.current], { name }))} />
</div>
<style>
  .switch-overlay { position: absolute; inset: 0; z-index: 4; display: grid; place-items: center; background: var(--bg-base); }
</style>
