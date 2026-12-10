<script lang="ts">
  /**
   * CLI/model token 灵动岛。聚合本机与已连接 bridge 的历史。
   */
  import { onMount, onDestroy } from 'svelte'
  import { cursorPosition, getCurrentWindow } from '@tauri-apps/api/window'
  import type { UnlistenFn } from '@tauri-apps/api/event'
  import { modelMonitorIpc, type ModelMonitorLayout } from './ipc'
  import { mountUsageIsland, nativeIslandStyle } from './desktop_usage_island'
  const panelWindowGutter = 14
  const panelOpenDurationMs = 340
  const panelCloseDurationMs = 280
  let startupPreview = $state(true)
  let startupPreviewTimer: number | null = null
  let revealed = $state(false)
  let hovered = false
  let opening = false
  let open = $state(false)
  let panelMounted = $state(false)
  let panelClosing = $state(false)
  let focusUnlisten: UnlistenFn | null = null
  let layoutUnlisten: UnlistenFn | null = null
  let nativeHoverUnlisten: UnlistenFn | null = null
  let resizeSequence = 0
  let previewHoverCheckPending = false
  let previewHideTimer: number | null = null
  let hoverTimer: number | null = null
  let panelSettleTimer: number | null = null
  let panelCloseTimer: number | null = null
  let panelFitFrame: number | null = null
  let panelHitWidth = $state(640)
  let panelHitHeight = $state(780)
  let notchHitWidth = $state(250)
  let panelElement: HTMLElement | null = null
  let panelSettled = false
  let monitorLayout: ModelMonitorLayout = $state({ isNotched: false, notchWidth: 185, notchHeight: 32, menuBarHeight: 24 })

  // Each overlay owns its display layout and startup clock independently.
  const compactVisible = $derived(startupPreview || monitorLayout.isNotched || revealed)

  let islandRoot = $state<HTMLDivElement>()
  let islandContent = $state<HTMLDivElement>()
  let panelObserver: ResizeObserver | undefined
  let notchObserver: ResizeObserver | undefined
  let notchMutationObserver: MutationObserver | undefined
  let contentObserver: MutationObserver | undefined
  function observeNotch() {
    notchObserver?.disconnect()
    const notch = islandContent?.querySelector<HTMLElement>('.kode-token-notch')
    if (!notch) return
    const measureNotch = () => {
      if (notch.offsetWidth > 0) notchHitWidth = notch.offsetWidth
    }
    measureNotch()
    notchObserver = new ResizeObserver(measureNotch)
    notchObserver.observe(notch)
  }
  function panelRef(node: HTMLElement | null) {
    panelObserver?.disconnect()
    contentObserver?.disconnect()
    panelElement = node
    if (!node) return
    const measure = () => {
      panelHitWidth = node.offsetWidth
      panelHitHeight = node.offsetHeight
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
      mountUsageIsland(islandContent, { open, present: panelMounted, setOpen, panelRef, onPanelAnimationEnd })
      observeNotch()
      if (!notchMutationObserver) {
        notchMutationObserver = new MutationObserver(observeNotch)
        notchMutationObserver.observe(islandContent, { childList: true, subtree: true })
      }
    }
  })

  $effect(() => {
    document.documentElement.dataset.kodeMenuCamera = String(monitorLayout.isNotched)
  })

  $effect(() => {
    const notchWidth = Math.max(96, monitorLayout.notchWidth)
    const fallbackCompactWidth = monitorLayout.isNotched ? notchWidth + 232 : 250
    const width = panelMounted ? panelHitWidth : compactVisible ? Math.max(fallbackCompactWidth, notchHitWidth) : notchWidth
    const height = panelMounted ? panelHitHeight : compactVisible ? Math.max(24, monitorLayout.notchHeight) : 4
    void modelMonitorIpc.setHitSize(width, height).catch(() => {
      // Outside Tauri the native pointer tracker is unavailable.
    })
  })

  async function setOpen(next: boolean) {
    if (next && panelClosing) return
    if (next ? open || opening : !open && !opening) return
    const sequence = ++resizeSequence
    if (next) {
      if (previewHideTimer != null) {
        window.clearTimeout(previewHideTimer)
        previewHideTimer = null
      }
      opening = true
      revealed = true
      if (panelCloseTimer != null) {
        window.clearTimeout(panelCloseTimer)
        panelCloseTimer = null
      }
      try {
        await modelMonitorIpc.setExpanded(true)
      } catch {
        if (sequence === resizeSequence) opening = false
        return
      }
      if (sequence !== resizeSequence) return
      // Give WKWebView one frame to commit the enlarged native surface before the
      // panel transition starts. Mounting it in the resize completion microtask can
      // make the first animation frame absorb surface allocation and layout together.
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      if (sequence !== resizeSequence) return
      opening = false
      panelSettled = false
      panelClosing = false
      panelMounted = true
      open = true
      if (panelSettleTimer != null) window.clearTimeout(panelSettleTimer)
      // reduced-motion 下没有 animationend；fallback 同时避免未来 CSS 动画改名后
      // 原生窗口一直停留在预留的展开高度。
      panelSettleTimer = window.setTimeout(settlePanelWindow, panelOpenDurationMs + 40)
      return
    }
    opening = false
    clearHoverTimer()
    revealed = true
    if (!panelMounted) {
      void modelMonitorIpc.setExpanded(false)
      retainPreviewBeforeHiding()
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
    void modelMonitorIpc.setExpanded(false)
    retainPreviewBeforeHiding()
  }

  function schedulePanelFit() {
    if (!open || panelClosing || !panelSettled || !panelElement || panelFitFrame != null) return
    panelFitFrame = window.requestAnimationFrame(() => {
      panelFitFrame = null
      if (!open || panelClosing || !panelSettled || !panelElement) return
      const height = Math.ceil(panelElement.scrollHeight + panelWindowGutter + 1)
      void modelMonitorIpc.fitHeight(height).catch(() => {
        // 尺寸收紧是视觉优化；窗口已关闭或显示器切换时允许这次请求自然失效。
      })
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

  function clearHoverTimer() {
    if (hoverTimer == null) return
    window.clearTimeout(hoverTimer)
    hoverTimer = null
  }

  function retainPreviewBeforeHiding() {
    if (previewHideTimer != null) return
    revealed = true
    // Start the hide delay only after the fold reaches the compact notch.
    previewHideTimer = window.setTimeout(() => {
      previewHideTimer = null
      revealed = false
    }, 1000)
    void resumePreviewIfPointed()
  }

  async function resumePreviewIfPointed() {
    if (previewHideTimer == null || panelClosing || previewHoverCheckPending) return
    const timer = previewHideTimer
    previewHoverCheckPending = true
    try {
      const currentWindow = getCurrentWindow()
      const [position, scale, cursor] = await Promise.all([
        currentWindow.outerPosition(), currentWindow.scaleFactor(), cursorPosition(),
      ])
      if (previewHideTimer !== timer || panelClosing) return
      // A native hover may still describe the old expanded window. Verify the
      // actual compact trigger, including Retina scaling, before reopening.
      const rect = islandRoot?.querySelector('.kode-token-notch')?.getBoundingClientRect()
      const x = (cursor.x - position.x) / scale
      const y = (cursor.y - position.y) / scale
      if (rect && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) {
        hovered = true
        await setOpen(true)
      }
    } catch {
      // If native pointer lookup fails, retain the normal timed hide.
    } finally {
      previewHoverCheckPending = false
    }
  }

  function onIslandEnter() {
    // During the retained preview, even a heartbeat can confirm that the
    // pointer stayed on the notch throughout the fold.
    if (previewHideTimer != null) {
      void resumePreviewIfPointed()
      return
    }
    // Native hover heartbeats repeat every 400ms; they must not restart the dwell.
    if (hovered) return
    hovered = true
    if (panelClosing) return
    revealed = true
    clearHoverTimer()
    if (open || opening) return
    hoverTimer = window.setTimeout(() => {
      hoverTimer = null
      if (hovered) void setOpen(true)
    }, 1000)
  }

  function onIslandLeave() {
    hovered = false
    if (panelClosing || previewHideTimer != null) return
    clearHoverTimer()
    hoverTimer = window.setTimeout(() => {
      hoverTimer = null
      if (open || opening) void setOpen(false)
      else revealed = false
    }, 220)
  }

  function dismiss() {
    clearHoverTimer()
    if (panelClosing || previewHideTimer != null) return
    if (open || opening) void setOpen(false)
    else revealed = false
  }

  function onWindowClick(event: MouseEvent) {
    if (islandRoot?.contains(event.target as Node)) return
    dismiss()
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      dismiss()
    }
  }



  async function syncMonitorLayout() {
    try {
      const next = await modelMonitorIpc.reposition()
      if (
        next.isNotched !== monitorLayout.isNotched
        || next.notchWidth !== monitorLayout.notchWidth
        || next.notchHeight !== monitorLayout.notchHeight
        || next.menuBarHeight !== monitorLayout.menuBarHeight
      ) {
        monitorLayout = next
      }
    } catch {
      // The monitor is optional outside Tauri and on unsupported desktops.
    }
  }

  onMount(() => {
    const style = document.createElement('style')
    style.textContent = nativeIslandStyle
    document.head.append(style)
    startupPreviewTimer = window.setTimeout(() => {
      startupPreviewTimer = null
      startupPreview = false
    }, 10_000)
    document.documentElement.dataset.window = 'model-monitor'
    // 刘海是硬件黑色，不跟随 app / system 的 light appearance。
    document.documentElement.dataset.theme = 'dark'
    // Rust 为每块显示器维护独立窗口并处理热插拔；前端只在挂载时读取一次本屏
    // 几何，避免周期性 reposition 和全屏 child-window 调整互相拉扯。
    void syncMonitorLayout()
    void modelMonitorIpc.onLayoutChanged((layout) => { monitorLayout = layout })
      .then((unlisten) => { layoutUnlisten = unlisten })
    void modelMonitorIpc.onNativeHoverChanged((hovered) => {
      if (hovered) onIslandEnter()
      else onIslandLeave()
    }).then((unlisten) => { nativeHoverUnlisten = unlisten })
    void getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (!focused) dismiss()
    }).then((unlisten) => { focusUnlisten = unlisten })
    return () => style.remove()
  })

  onDestroy(() => {
    if (startupPreviewTimer != null) window.clearTimeout(startupPreviewTimer)
    if (islandContent) mountUsageIsland(islandContent, null)
    panelObserver?.disconnect()
    notchObserver?.disconnect()
    notchMutationObserver?.disconnect()
    contentObserver?.disconnect()
    delete document.documentElement.dataset.kodeMenuCamera
    clearHoverTimer()
    if (previewHideTimer != null) window.clearTimeout(previewHideTimer)
    if (panelSettleTimer != null) window.clearTimeout(panelSettleTimer)
    if (panelCloseTimer != null) window.clearTimeout(panelCloseTimer)
    if (panelFitFrame != null) window.cancelAnimationFrame(panelFitFrame)
    focusUnlisten?.()
    layoutUnlisten?.()
    nativeHoverUnlisten?.()
    delete document.documentElement.dataset.window
  })
</script>

<svelte:window onclick={onWindowClick} onkeydown={onWindowKeydown} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="model-island" class:revealed={compactVisible || panelMounted}
  style={`--kode-camera-center:50%;--kode-camera-gap:${Math.max(96, monitorLayout.notchWidth)}px;--kode-menu-height:${Math.max(24, monitorLayout.notchHeight)}px`}
  bind:this={islandRoot} onmouseenter={onIslandEnter} onmouseleave={onIslandLeave}>
  <div bind:this={islandContent}></div>
</div>

<style>
  :global(html[data-window='model-monitor']),
  :global(html[data-window='model-monitor'] body),
  :global(html[data-window='model-monitor'] #app) {
    width: 100%; height: 100%; margin: 0; overflow: hidden; background: transparent !important;
  }
  .model-island :global(.kode-token-panel) {
    max-height: calc(100dvh - 14px);
  }
  .model-island:not(.revealed) :global(.kode-token-notch:not(:focus-visible)) {
    opacity: 0; transform: translateY(-100%);
  }
</style>
