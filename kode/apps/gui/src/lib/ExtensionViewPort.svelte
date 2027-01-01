<script lang="ts" module>
  import { ExtensionPortDriver, ViewClaimCoordinator } from './extension_view_port'

  // Every mounted port drives the same native webview per extension view.
  // Only the most recent claimant may hide it, so tab switches cannot race a
  // late teardown of the previous tab's port against the new one's show.
  const viewClaims = new ViewClaimCoordinator()
</script>

<script lang="ts">
  import StartupProgress from './StartupProgress.svelte'
  import { onDestroy, untrack } from 'svelte'
  import { describeError, diag, diagError } from './diagnostics'
  import { extensionIpc } from './ipc'
  import { extensionProgress, type ViewTarget } from './extensions'
  import { currentLocale, t } from './i18n'

  let {
    target,
    sessionRef,
    visible,
    blocked,
    phase = $bindable('starting'),
    error = $bindable(''),
    retryToken = $bindable(0),
    onSessionRefApplied,
    onFallbackToTui,
  }: {
    target: ViewTarget
    /** Runtime session id the view should open (dsh session id). */
    sessionRef: string | undefined
    visible: boolean
    /** A modal or dropdown is open over the session area. */
    blocked: boolean
    /** Whether the page is up; Kode keeps its chrome until it is. */
    phase?: 'starting' | 'ready' | 'error'
    /** The page's own error text, once it failed to start. */
    error?: string
    /** Bumped by the owner to show the page again after it gave up waiting. */
    retryToken?: number
    /** Called once a non-empty `sessionRef` fragment has been delivered to the host view. */
    onSessionRefApplied?: (sessionRef: string) => void
    /** Escape hatch back to TUI if the extension view fails to start. */
    onFallbackToTui?: () => void
  } = $props()

  const tr = (key: string, params?: Record<string, string | number>) => {
    void $currentLocale
    return t(key, params)
  }

  // The bound phase outlives this port; a revisit retries a failed start.
  if (phase === 'error') phase = 'starting'

  let host: HTMLDivElement | undefined = $state()
  let attempt = $state(0)

  const startup = $derived($extensionProgress[target.extension])
  const shown = $derived(visible && !blocked)

  function rect() {
    if (!host) return null
    const box = host.getBoundingClientRect()
    return {
      x: Math.round(box.left),
      y: Math.round(box.top),
      width: Math.round(box.width),
      height: Math.round(box.height),
    }
  }

  let frame = 0
  function sync() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      driver.syncLayout(phase)
    })
  }

  const driver = new ExtensionPortDriver({
    claims: viewClaims,
    rect,
    showView: (extension, view, box, nextFragment) => extensionIpc.showView(extension, view, box, nextFragment),
    hideViews: (extension, view) => extensionIpc.hideViews(extension, view),
    onPhase: (nextPhase, nextError) => {
      phase = nextPhase
      error = nextError
    },
    onSessionRefApplied: (appliedSession) => onSessionRefApplied?.(appliedSession),
    onSync: sync,
    onShowStart: ({ extension, view, attempt: currentAttempt, session }) => {
      diag('info', 'dsh', 'showing the view page', { extension, view, attempt: currentAttempt, session })
    },
    onShowReady: ({ extension, view, elapsedMs }) => {
      diag('info', 'dsh', 'the view page is up', { extension, view, elapsedMs })
    },
    onShowError: ({ extension, view, elapsedMs, error: e }) => {
      diagError('dsh', 'showing the view page failed', e, { extension, view, elapsedMs })
    },
    onSyncError: ({ extension, error: e }) => {
      diag('warn', 'dsh', 'placing the view page failed', { extension, error: describeError(e) })
    },
  })

  $effect(() => {
    const extension = target.extension
    const view = target.view.id
    const currentSessionRef = sessionRef
    const currentAttempt = attempt
    const shouldShow = shown && Boolean(host)
    untrack(() => {
      void driver.reconcile({
        extension,
        view,
        sessionRef: currentSessionRef,
        attempt: currentAttempt,
        shouldShow,
        phase,
      })
    })
  })

  // Follow layout changes (sidebar, inspector drag, bottom terminal, window).
  // Grid column transitions move the port without always resizing it, so
  // also settle on transitionend.
  $effect(() => {
    if (!host || !shown) return
    const observer = new ResizeObserver(sync)
    observer.observe(host)
    window.addEventListener('resize', sync)
    document.addEventListener('transitionend', sync, true)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', sync)
      document.removeEventListener('transitionend', sync, true)
    }
  })

  onDestroy(() => {
    cancelAnimationFrame(frame)
    driver.hide()
  })

  function retry() {
    diag('info', 'dsh', 'showing the view page again', { extension: target.extension, attempt })
    driver.resetForRetry()
    phase = 'starting'
    error = ''
    attempt += 1
  }

  // The owner asks for another try once it has told the user the page never came up.
  let seenRetry = untrack(() => retryToken)
  $effect(() => {
    const token = retryToken
    if (token === seenRetry) return
    seenRetry = token
    retry()
  })
</script>

<div class="ext-port" bind:this={host}>
  {#if phase === 'starting'}
    <div class="ext-state">
      <StartupProgress {retry} detail={startup?.message || tr('extensions.view.starting', { name: target.extensionName })}
        percent={startup?.percent ?? (startup?.total ? 100 * (startup.step ?? 0) / startup.total : 10)} />
    </div>
  {:else if phase === 'error'}
    <div class="ext-state error" role="alert">
      <strong>{tr('extensions.view.failed', { name: target.extensionName })}</strong>
      <pre>{error}</pre>
      <div class="ext-actions">
        <button class="btn" onclick={retry}>{tr('extensions.view.retry')}</button>
        {#if onFallbackToTui}
          <button class="btn" onclick={onFallbackToTui}>{tr('extensions.progress.toTui')}</button>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .ext-port {
    position: relative;
    width: 100%;
    height: 100%;
    background: var(--bg-base);
  }
  .ext-state {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-3);
    color: var(--fg-secondary);
    font-size: var(--fs-sm);
  }
  .ext-state.error pre {
    max-width: min(640px, 90%);
    max-height: 40%;
    overflow: auto;
    margin: 0;
    padding: var(--sp-3);
    border-radius: var(--rad-md);
    background: var(--bg-pre);
    color: var(--fg-secondary);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    white-space: pre-wrap;
  }
  .ext-state.error strong {
    color: var(--st-err);
  }
  .ext-actions {
    display: flex;
    gap: var(--sp-2);
  }
  .btn {
    padding: var(--sp-1) var(--sp-3);
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-sm);
    background: var(--bg-elevated);
    color: var(--fg-primary);
    cursor: pointer;
  }
</style>
