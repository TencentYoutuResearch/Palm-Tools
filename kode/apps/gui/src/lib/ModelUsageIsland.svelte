<script lang="ts">
  /**
   * 系统级 CLI/model token 与订阅额度刘海窗口（与 DSH Desktop 共享同一套组件、布局与屏幕跟随语义）。
   */
  import { onMount, onDestroy } from 'svelte'
  import { getCurrentWindow, getCurrentWebviewWindow, type UnlistenFn } from './host_bridge.ts'
  import { modelMonitorIpc, type ModelMonitorLayout, type ModelMonitorPreferences } from './ipc'
  import { mountUsageIsland, nativeIslandStyle } from './desktop_usage_island'
  import { isMacPlatform } from './platform'

  const panelWindowGutter = 8
  const panelOpenDurationMs = 340
  const panelCloseDurationMs = 280

  let opening = false
  let open = $state(false)
  let panelMounted = $state(false)
  let panelClosing = $state(false)
  let focusUnlisten: UnlistenFn | null = null
  let dismissUnlisten: UnlistenFn | null = null
  let layoutUnlisten: UnlistenFn | null = null
  let preferencesUnlisten: UnlistenFn | null = null
  let resizeSequence = 0
  let panelSettleTimer: number | null = null
  let panelCloseTimer: number | null = null
  let panelFitFrame: number | null = null
  let panelElement: HTMLElement | null = null
  let panelSettled = false
  let lastReportedWidth = 0
  let lastReportedWing = 0
  let lastReportedHudHeight = -1
  let monitorLayout: ModelMonitorLayout = $state({
    isNotched: false,
    notchWidth: 185,
    notchHeight: 28,
    menuBarHeight: 28,
    cameraCenter: 125,
    wingWidth: 116,
  })

  let islandRoot = $state<HTMLDivElement>()
  let islandContent = $state<HTMLDivElement>()
  let panelObserver: ResizeObserver | undefined
  let contentObserver: MutationObserver | undefined

  function applyLayout(next: ModelMonitorLayout) {
    monitorLayout = next
    const root = document.documentElement
    root.dataset.kodeMenuCamera = String(next.isNotched)
    root.style.setProperty('--kode-camera-gap', `${next.notchWidth}px`)
    root.style.setProperty('--kode-camera-center', `${next.cameraCenter}px`)
    root.style.setProperty('--kode-wing-width', `${next.wingWidth}px`)
    root.style.setProperty('--kode-menu-height', `${next.notchHeight}px`)
  }

  function onMetrics({ width, wing }: { width: number; wing: number }) {
    const nextWidth = Math.max(96, Math.round(width))
    const nextWing = Math.max(48, Math.round(wing))
    if (nextWidth === lastReportedWidth && nextWing === lastReportedWing) return
    lastReportedWidth = nextWidth
    lastReportedWing = nextWing
    void modelMonitorIpc.setMetrics(nextWidth, nextWing).then(applyLayout).catch((err) => {
      console.warn('[model-monitor]', err)
    })
  }

  function onHudHeight({ width, height }: { width: number; height: number }) {
    const nextHeight = Math.max(0, Math.ceil(height))
    const nextWidth = Math.max(0, Math.round(width))
    if (!Number.isFinite(nextHeight) || !Number.isFinite(nextWidth)) return
    if (nextHeight === lastReportedHudHeight) return
    lastReportedHudHeight = nextHeight
    // Width stays owned by `setMetrics`; only the extra HUD room is requested here.
    void modelMonitorIpc.setHitSize(nextWidth, nextHeight).catch((err) => {
      lastReportedHudHeight = -1
      console.warn('[model-monitor]', err)
    })
  }

  function panelRef(node: HTMLElement | null) {
    panelObserver?.disconnect()
    contentObserver?.disconnect()
    panelElement = node
    if (!node) return
    const measure = () => {
      schedulePanelFit()
    }
    measure()
    panelObserver = new ResizeObserver(measure)
    panelObserver.observe(node)
    contentObserver = new MutationObserver(schedulePanelFit)
    contentObserver.observe(node, { childList: true, characterData: true, subtree: true })
  }

  $effect(() => {
    if (islandContent) {
      mountUsageIsland(islandContent, {
        open,
        present: panelMounted,
        isNotched: monitorLayout.isNotched,
        setOpen,
        panelRef,
        onPanelAnimationEnd,
        onMetrics,
        onHudHeight,
      })
    }
  })

  async function setOpen(next: boolean) {
    if (next && panelClosing) {
      if (panelCloseTimer != null) {
        window.clearTimeout(panelCloseTimer)
        panelCloseTimer = null
      }
      panelClosing = false
      panelSettled = false
      panelMounted = true
      open = true
      if (panelSettleTimer != null) window.clearTimeout(panelSettleTimer)
      panelSettleTimer = window.setTimeout(settlePanelWindow, panelOpenDurationMs + 40)
      return
    }
    if (next ? open || opening : !open && !opening) return
    const sequence = ++resizeSequence
    if (next) {
      opening = true
      if (panelCloseTimer != null) {
        window.clearTimeout(panelCloseTimer)
        panelCloseTimer = null
      }
      try {
        const layout = await modelMonitorIpc.setExpanded(true)
        applyLayout(layout)
      } catch {
        if (sequence === resizeSequence) opening = false
        return
      }
      if (sequence !== resizeSequence) return
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      if (sequence !== resizeSequence) return
      opening = false
      panelSettled = false
      panelClosing = false
      panelMounted = true
      open = true
      if (panelSettleTimer != null) window.clearTimeout(panelSettleTimer)
      panelSettleTimer = window.setTimeout(settlePanelWindow, panelOpenDurationMs + 40)
      return
    }
    opening = false
    if (!panelMounted) {
      void modelMonitorIpc.setExpanded(false).then(applyLayout).catch(() => {})
      return
    }
    panelSettled = false
    if (panelSettleTimer != null) {
      window.clearTimeout(panelSettleTimer)
      panelSettleTimer = null
    }
    open = false
    panelClosing = true
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    panelCloseTimer = window.setTimeout(
      finishPanelClose,
      reducedMotion ? 0 : panelCloseDurationMs + 40,
    )
  }

  function finishPanelClose() {
    if (panelCloseTimer != null) {
      window.clearTimeout(panelCloseTimer)
      panelCloseTimer = null
    }
    if (open || !panelClosing) return
    panelMounted = false
    panelClosing = false
    void modelMonitorIpc.setExpanded(false).then(applyLayout).catch(() => {})
  }

  function schedulePanelFit() {
    if (!open || panelClosing || !panelSettled || !panelElement || panelFitFrame != null) return
    panelFitFrame = window.requestAnimationFrame(() => {
      panelFitFrame = null
      if (!open || panelClosing || !panelSettled || !panelElement) return
      const height = Math.ceil(panelElement.scrollHeight + panelWindowGutter)
      void modelMonitorIpc.fitHeight(height).catch(() => {})
    })
  }

  function settlePanelWindow() {
    if (panelSettleTimer != null) {
      window.clearTimeout(panelSettleTimer)
      panelSettleTimer = null
    }
    if (!open || panelClosing) return
    panelSettled = true
    schedulePanelFit()
  }

  function onPanelAnimationEnd(event: AnimationEvent) {
    if (event.target === event.currentTarget && event.animationName === 'kode-island-unfold') {
      settlePanelWindow()
    } else if (event.target === event.currentTarget && event.animationName === 'kode-island-fold') {
      finishPanelClose()
    }
  }

  function dismiss() {
    if (panelClosing) return
    if (open || opening) void setOpen(false)
  }

  function isInsideIsland(target: EventTarget | null) {
    if (!(target instanceof Node)) return false
    const rail = islandRoot?.querySelector('.kode-token-rail')
    return rail ? rail.contains(target) : Boolean(islandRoot?.contains(target))
  }

  function onWindowPointerDown(event: PointerEvent) {
    if (isInsideIsland(event.target)) return
    dismiss()
  }

  function onWindowClick(event: MouseEvent) {
    if (isInsideIsland(event.target)) return
    dismiss()
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      dismiss()
    }
  }

  async function syncMonitorLayout(retried = false) {
    try {
      const next = await modelMonitorIpc.reposition()
      applyLayout(next)
    } catch (err) {
      console.warn('[model-monitor]', err)
      // Optional outside Tauri and on unsupported desktops; one retry covers a
      // window that was not ready yet during the first mount.
      if (!retried) window.setTimeout(() => void syncMonitorLayout(true), 250)
    }
  }

  function applyPreferences(prefs: ModelMonitorPreferences) {
    if (prefs.tokenIsland === false && (open || opening)) void setOpen(false)
  }

  onMount(() => {
    document.documentElement.dataset.window = 'model-monitor'
    document.documentElement.dataset.theme = 'dark'
    applyLayout(monitorLayout)
    const style = document.createElement('style')
    style.textContent = nativeIslandStyle
    document.head.append(style)
    void syncMonitorLayout()
    void modelMonitorIpc.onLayoutChanged(applyLayout)
      .then((unlisten) => { layoutUnlisten = unlisten })
      .catch((err) => { console.warn('[model-monitor]', err) })
    void modelMonitorIpc.getPreferences().then(applyPreferences).catch((err) => {
      console.warn('[model-monitor]', err)
    })
    void modelMonitorIpc.onPreferencesChanged(applyPreferences)
      .then((unlisten) => { preferencesUnlisten = unlisten })
      .catch((err) => { console.warn('[model-monitor]', err) })
    // macOS dismisses through the native monitor: an outside press or a hidden
    // owner window. Blur is unusable there because native popups (e.g. the
    // `datetime-local` picker) steal focus without the user leaving the island.
    void getCurrentWebviewWindow().listen<null>('model-monitor-dismiss-requested', () => {
      dismiss()
    }).then((unlisten) => { dismissUnlisten = unlisten })
      .catch(() => {})
    if (!isMacPlatform(navigator.userAgent)) {
      void getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (!focused && !opening && open) dismiss()
      }).then((unlisten) => { focusUnlisten = unlisten })
        .catch(() => {})
    }
    return () => style.remove()
  })

  onDestroy(() => {
    if (islandContent) mountUsageIsland(islandContent, null)
    panelObserver?.disconnect()
    contentObserver?.disconnect()
    const root = document.documentElement
    delete root.dataset.kodeMenuCamera
    delete root.dataset.window
    root.style.removeProperty('--kode-camera-gap')
    root.style.removeProperty('--kode-camera-center')
    root.style.removeProperty('--kode-wing-width')
    root.style.removeProperty('--kode-menu-height')
    if (panelSettleTimer != null) window.clearTimeout(panelSettleTimer)
    if (panelCloseTimer != null) window.clearTimeout(panelCloseTimer)
    if (panelFitFrame != null) window.cancelAnimationFrame(panelFitFrame)
    focusUnlisten?.()
    dismissUnlisten?.()
    layoutUnlisten?.()
    preferencesUnlisten?.()
  })
</script>

<svelte:window onpointerdown={onWindowPointerDown} onclick={onWindowClick} onkeydown={onWindowKeydown} />

<div class="model-island" bind:this={islandRoot}>
  <div bind:this={islandContent}></div>
</div>

<style>
  :global(html[data-window='model-monitor']),
  :global(html[data-window='model-monitor'] body),
  :global(html[data-window='model-monitor'] #app) {
    width: 100%;
    height: 100%;
    margin: 0;
    padding: 0;
    overflow: hidden;
    background: transparent !important;
    font-family: -apple-system, BlinkMacSystemFont, sans-serif !important;
    font-size: 16px !important;
    line-height: normal;
    color-scheme: dark;
    scrollbar-width: thin;
    scrollbar-color: var(--bd-strong) transparent;
  }
  :global(html[data-window='model-monitor'] ::-webkit-scrollbar) {
    width: 6px;
    height: 6px;
  }
  :global(html[data-window='model-monitor'] ::-webkit-scrollbar-thumb) {
    background: var(--bd-strong);
    border-radius: 3px;
    border: 0;
  }
  .model-island {
    width: 100%;
    height: 100%;
  }
  .model-island :global(.kode-token-panel) {
    max-height: calc(100dvh - 8px);
  }
</style>
