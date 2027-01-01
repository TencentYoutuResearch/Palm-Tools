<script lang="ts" module>
  import { ViewClaimCoordinator, canAbsorbClearedFragment, sameShowSignature, viewClaimKey, type ShowSignature } from './extension_view_port'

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
  let claim = 0
  let claimedTarget: { extension: string; view: string; key: string } | null = null
  let activeShow: ShowSignature | null = null
  let attempt = $state(0)

  const startup = $derived($extensionProgress[target.extension])
  const fragment = $derived(sessionRef ? `kode-open-session=${encodeURIComponent(sessionRef)}` : null)
  const shown = $derived(visible && !blocked)

  function rect() {
    const box = host!.getBoundingClientRect()
    return {
      x: Math.round(box.left),
      y: Math.round(box.top),
      width: Math.round(box.width),
      height: Math.round(box.height),
    }
  }

  let lastRect: { x: number; y: number; width: number; height: number } | null = null
  function sameRect(a: typeof lastRect, b: { x: number; y: number; width: number; height: number }) {
    return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  }

  /** Fragment this port last delivered; re-showing after an overlay must not
   *  pull the page back from a session the user opened inside it. */
  let applied: string | null = null

  async function show(signature: ShowSignature, session: string | null) {
    if (!host) return
    const targetKey = viewClaimKey(signature.extension, signature.view)
    if (claimedTarget && claimedTarget.key !== targetKey) hide()
    claim = viewClaims.acquire(targetKey)
    claimedTarget = { extension: signature.extension, view: signature.view, key: targetKey }
    activeShow = signature
    const mine = claim
    const next = signature.fragment
    const started = Date.now()
    const { extension, view } = signature
    diag('info', 'dsh', 'showing the view page', { extension, view, attempt: signature.attempt, session })
    try {
      const box = rect()
      await extensionIpc.showView(extension, view, box, next === applied ? null : next)
      if (mine !== claim || claimedTarget?.key !== targetKey) return settleLate(extension, view, mine)
      lastRect = box
      applied = next
      phase = 'ready'
      error = ''
      if (session && next) onSessionRefApplied?.(session)
      diag('info', 'dsh', 'the view page is up', { extension, view, elapsedMs: Date.now() - started })
      // Starting can take minutes; Kode's chrome may have collapsed around
      // the port meanwhile, so place the view where the port is now.
      sync()
    } catch (e) {
      if (mine !== claim || claimedTarget?.key !== targetKey) return
      activeShow = null
      phase = 'error'
      error = e instanceof Error ? e.message : String(e)
      diagError('dsh', 'showing the view page failed', e, { extension, view, elapsedMs: Date.now() - started })
    }
  }

  function hide() {
    const mine = claim
    const target = claimedTarget
    claim = 0
    claimedTarget = null
    activeShow = null
    lastRect = null
    if (!mine || !target) return
    viewClaims.release(target.key, mine, () => {
      void extensionIpc.hideViews(target.extension, target.view).catch(() => {})
    })
  }

  /** A show that lands after this port let go of the view (left the mode,
   *  switched tabs) would leave it on screen over Kode; hide it again unless
   *  another port has claimed this view identity since. */
  function settleLate(extension: string, view: string, mine: number) {
    const targetKey = viewClaimKey(extension, view)
    viewClaims.settleLate(targetKey, mine, () => {
      void extensionIpc.hideViews(extension, view).catch(() => {})
    })
  }

  $effect(() => {
    const extension = target.extension
    const view = target.view.id
    const nextFragment = fragment
    const currentAttempt = attempt
    const shouldShow = shown && Boolean(host)
    untrack(() => {
      if (nextFragment === null) applied = null
      if (shouldShow) {
        // A failure waits for Retry instead of looping.
        if (phase === 'error') return
        const signature: ShowSignature = { extension, view, fragment: nextFragment, attempt: currentAttempt }
        const targetKey = viewClaimKey(extension, view)
        if (claimedTarget?.key === targetKey && viewClaims.isLatest(targetKey, claim)) {
          if (sameShowSignature(activeShow, signature)) {
            if (phase === 'ready') sync()
            return
          }
          if (canAbsorbClearedFragment(activeShow, signature, phase)) {
            activeShow = signature
            sync()
            return
          }
        }
        void show(signature, sessionRef ?? null)
      } else {
        hide()
      }
    })
  })

  let frame = 0
  function sync() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      if (host && claim && claimedTarget && viewClaims.isLatest(claimedTarget.key, claim) && phase === 'ready') {
        const box = rect()
        if (sameRect(lastRect, box)) return
        lastRect = box
        const mine = claim
        const { extension, view, key: targetKey } = claimedTarget
        void extensionIpc.showView(extension, view, box, null)
          .then(() => { if (mine !== claim || claimedTarget?.key !== targetKey) settleLate(extension, view, mine) })
          .catch((e) => {
            lastRect = null
            diag('warn', 'dsh', 'placing the view page failed', { extension, error: describeError(e) })
          })
      }
    })
  }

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
    hide()
  })

  function retry() {
    diag('info', 'dsh', 'showing the view page again', { extension: target.extension, attempt })
    applied = null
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
