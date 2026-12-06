<script lang="ts">
  /**
   * CLI/model token 灵动岛。聚合本机与已连接 bridge 的历史。
   */
  import { onMount, onDestroy } from 'svelte'
  import { cursorPosition, getCurrentWindow } from '@tauri-apps/api/window'
  import type { UnlistenFn } from '@tauri-apps/api/event'
  import Icon from './Icon.svelte'
  import BackendIcon from './BackendIcon.svelte'
  import { modelMonitorIpc, modelUsageIpc, type ModelMonitorLayout, type ModelUsagePeriod, type ModelUsageSnapshot, type BackendQuotaSnapshot } from './ipc'
  import { compactModelName, formatTokens } from './model_alias'
  import { createModelUsageHistory } from './model_usage_history'

  type ModelUsageDay = ModelUsageSnapshot['daily'][number]

  const periods: { id: ModelUsagePeriod; label: string }[] = [
    { id: 'today', label: 'Today' },
    { id: 'month', label: 'Month' },
    { id: 'all', label: 'All time' },
  ]
  import { backendLabel, summarizeBackends, filterRowsAndTotals, buildHeatmapDays, quotaSeverity, formatResetCountdown, formatCompactReset, compactQuotaLabel, formatQuotaMeta, highestQuotaPressure, groupRowsByBackend } from './model_usage_view'
  const panelWindowGutter = 14
  const panelOpenDurationMs = 360
  const panelCloseDurationMs = 300

  let startupPreview = $state(true)
  let startupPreviewTimer: number | null = null
  let revealed = $state(false)
  let hovered = false
  let opening = false
  let open = $state(false)
  let panelMounted = $state(false)
  let panelClosing = $state(false)
  let period: ModelUsagePeriod = $state('today')
  let snapshot = $state<ModelUsageSnapshot | null>(null)
  let todaySnapshot = $state<ModelUsageSnapshot | null>(null)
  let allDaily = $state<ModelUsageDay[] | null>(null)
  const allHistory = createModelUsageHistory(
    () => modelUsageIpc.snapshot('all'),
    (full) => { allDaily = full.daily },
  )
  let loading = $state(false)
  let error = $state<string | null>(null)
  let refreshTimer: number | null = null
  let refreshSequence = 0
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
  let panelHitWidth = $state(654)
  let panelHitHeight = $state(708)
  let panelElement: HTMLElement | null = null
  let panelSettled = false
  let monitorLayout: ModelMonitorLayout = $state({ isNotched: false, notchWidth: 185, notchHeight: 32, menuBarHeight: 24 })

  // Each overlay owns its display layout and startup clock independently.
  const compactVisible = $derived(startupPreview || monitorLayout.isNotched || revealed)

  let islandRoot = $state<HTMLDivElement>()
  let byBackend = $state(true)
  let selectedBackend = $state<string | null>(null)
  let quotaSnapshot = $state<BackendQuotaSnapshot | null>(null)
  let quotaLoading = $state(false)
  let quotaNow = $state(Date.now())
  const quotaPressure = $derived(highestQuotaPressure(quotaSnapshot))
  async function refreshQuota(force = false) {
    if (quotaLoading) return
    quotaLoading = true
    try { quotaSnapshot = await modelUsageIpc.quota(force); quotaNow = Date.now() } catch { /* Older bridge or unavailable quota. */ }
    finally { quotaLoading = false }
  }
  const filtered = $derived(filterRowsAndTotals(snapshot?.rows ?? [], selectedBackend))
  const groups = $derived(byBackend && !selectedBackend ? groupRowsByBackend(filtered.rows) : [{backend:"",rows:filtered.rows,total_tokens:filtered.totals.total_tokens,modelCount:filtered.rows.length,sharePct:100,requests:filtered.totals.requests}])
  const maxTokens = $derived(Math.max(1, ...filtered.rows.map(row=>row.total_tokens)))
  const backendTotals = $derived(summarizeBackends(snapshot?.rows ?? []))
  const historyDaily = $derived.by(() => {
    const source = period === 'all' ? (snapshot?.daily ?? []) : (allDaily ?? snapshot?.daily ?? [])
    return source
  })
  const heatmapDays = $derived(buildHeatmapDays(historyDaily, todaySnapshot?.daily.at(-1)?.date, selectedBackend))
  const heatMax = $derived(Math.max(1, ...heatmapDays.map((day) => day.total_tokens)))
  const trendDays = $derived(heatmapDays.slice(-30))
  const trendMax = $derived(Math.max(1, ...trendDays.map((day) => day.total_tokens)))
  const trendPoints = $derived.by(() => trendDays.map((day, index) => {
    const x = trendDays.length <= 1 ? 300 : index / (trendDays.length - 1) * 300
    const y = 48 - (day.total_tokens / trendMax * 42)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  }).join(' '))

  $effect(() => {
    void monitorLayout.notchWidth
    void monitorLayout.notchHeight
    if (panelElement) updatePanelMorphMetrics(panelElement)
  })

  $effect(() => {
    const notchWidth = Math.max(96, monitorLayout.notchWidth)
    const width = panelMounted ? panelHitWidth : compactVisible ? notchWidth + 180 : notchWidth
    const height = panelMounted ? panelHitHeight : compactVisible ? Math.max(24, monitorLayout.notchHeight) : 4
    void modelMonitorIpc.setHitSize(width, height).catch(() => {
      // Outside Tauri the native pointer tracker is unavailable.
    })
  })

  function refreshHistory(force = false) {
    if (allHistory.needsRefresh(force)) {
      void allHistory.load().catch(() => {})
    }
  }

  async function refresh(nextPeriod = period, forceHistory = false) {
    const sequence = ++refreshSequence
    loading = true
    error = null
    try {
      const next = await (nextPeriod === 'all' ? allHistory.load() : modelUsageIpc.snapshot(nextPeriod))
      if (nextPeriod === 'today') todaySnapshot = next
      if (nextPeriod !== 'all' && (forceHistory || open || panelMounted)) refreshHistory(forceHistory)
      if (sequence === refreshSequence) snapshot = next
    } catch (cause) {
      if (sequence === refreshSequence) error = String(cause)
    } finally {
      if (sequence === refreshSequence) loading = false
    }
  }

  async function selectPeriod(next: ModelUsagePeriod) {
    if (next === period && snapshot) return
    period = next
    await refresh(next)
  }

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
      } catch (cause) {
        if (sequence === resizeSequence) {
          opening = false
          error = String(cause)
        }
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
      if (period === 'all') {
        if (allHistory.needsRefresh()) void refresh('all')
      } else refreshHistory()
      if (panelSettleTimer != null) window.clearTimeout(panelSettleTimer)
      // reduced-motion 下没有 animationend；fallback 同时避免未来 CSS 动画改名后
      // 原生窗口一直停留在 720px 的 staging 高度。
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
      const height = Math.ceil(panelElement.offsetHeight + panelWindowGutter)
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
    if (event.target === event.currentTarget && event.animationName === 'island-unfold') {
      settlePanelWindow()
    } else if (event.target === event.currentTarget && event.animationName === 'island-fold') {
      finishPanelClose()
    }
  }

  function observePanel(node: HTMLElement) {
    panelElement = node
    updatePanelMorphMetrics(node)
    const observer = new ResizeObserver(() => {
      updatePanelMorphMetrics(node)
      schedulePanelFit()
    })
    observer.observe(node)
    return {
      destroy() {
        observer.disconnect()
        if (panelElement === node) panelElement = null
      },
    }
  }

  function updatePanelMorphMetrics(node: HTMLElement) {
    const fullWidth = Math.max(1, node.offsetWidth)
    const fullHeight = Math.max(1, node.offsetHeight)
    panelHitWidth = fullWidth
    panelHitHeight = fullHeight
    const closedWidth = Math.min(fullWidth, Math.max(96, monitorLayout.notchWidth) + 180)
    const closedHeight = Math.min(fullHeight, Math.max(24, monitorLayout.notchHeight))
    node.style.setProperty('--panel-closed-scale-x', String(closedWidth / fullWidth))
    node.style.setProperty('--panel-closed-scale-y', String(closedHeight / fullHeight))
  }

  function toggle() {
    clearHoverTimer()
    // hover 已经展开时，点击不应立刻反向折叠，否则会产生一次明显闪烁。
    if (!open) void setOpen(true)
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
      const rect = islandRoot?.querySelector('.island-trigger')?.getBoundingClientRect()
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



  function heatLevel(tokens: number): number {
    if (tokens <= 0) return 0
    return Math.max(1, Math.min(4, Math.ceil(tokens / heatMax * 4)))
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
    startupPreviewTimer = window.setTimeout(() => {
      startupPreviewTimer = null
      startupPreview = false
    }, 10_000)
    document.documentElement.dataset.window = 'model-monitor'
    // 刘海是硬件黑色，不跟随 app / system 的 light appearance。
    document.documentElement.dataset.theme = 'dark'
    void refresh('today')
    void refreshQuota()
    // Rust 为每块显示器维护独立窗口并处理热插拔；前端只在挂载时读取一次本屏
    // 几何，避免周期性 reposition 和全屏 child-window 调整互相拉扯。
    void syncMonitorLayout()
    void modelMonitorIpc.onLayoutChanged((layout) => { monitorLayout = layout })
      .then((unlisten) => { layoutUnlisten = unlisten })
    void modelMonitorIpc.onNativeHoverChanged((hovered) => {
      if (hovered) onIslandEnter()
      else onIslandLeave()
    }).then((unlisten) => { nativeHoverUnlisten = unlisten })
    refreshTimer = window.setInterval(() => {
      quotaNow = Date.now()
      void refreshQuota()
      if (period === 'today') void refresh('today')
      else if ((open || panelMounted) && allHistory.needsRefresh()) {
        if (period === 'all') void refresh('all')
        else refreshHistory()
      }
    }, 60_000)
    void getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (!focused) dismiss()
    }).then((unlisten) => { focusUnlisten = unlisten })
  })

  onDestroy(() => {
    if (startupPreviewTimer != null) window.clearTimeout(startupPreviewTimer)
    if (refreshTimer != null) window.clearInterval(refreshTimer)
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
<div
  class="model-island"
  class:notched={monitorLayout.isNotched}
  class:revealed={compactVisible || panelMounted}
  class:expanded-surface={panelMounted}
  style={`--notch-width:${Math.max(96, monitorLayout.notchWidth)}px;--notch-height:${Math.max(24, monitorLayout.notchHeight)}px;--menu-bar-height:${Math.max(24, monitorLayout.menuBarHeight)}px;--closed-width:${Math.max(96, monitorLayout.notchWidth) + 180}px`}
  bind:this={islandRoot}
  onmouseenter={onIslandEnter}
  onmouseleave={onIslandLeave}
>
  <button
    type="button"
    class="island-trigger"
    aria-label="Open model token monitor"
    aria-expanded={open}
    onclick={toggle}
    onfocus={() => { revealed = true }}
  >
    <span class="trigger-side trigger-left">
      <span><strong>KODE</strong><small>MODEL TRAFFIC</small></span>
    </span>
    <span class="notch-gap" aria-hidden="true"></span>
    <span class="trigger-side trigger-right">
      <span><strong>{todaySnapshot ? formatTokens(todaySnapshot.totals.total_tokens) : '—'}</strong><small>TODAY {#if quotaPressure >= 80}<i title="Subscription quota pressure" style={`display:inline-block;width:5px;height:5px;border-radius:50%;background:${quotaPressure>=95?"#ea6262":"#e4a43b"}`}></i>{/if}</small></span>
    </span>
  </button>

  {#if panelMounted}
    <section
      class="usage-panel"
      class:closing={panelClosing}
      aria-label="Model token monitor"
      use:observePanel
      onanimationend={onPanelAnimationEnd}
    >
      <header class="panel-header">
        <div class="header-title">
          <h2>Model traffic</h2>
          <span class="eyebrow">LOCAL + REMOTE</span>
        </div>
        <div class="header-actions">
          <div class="period-tabs" role="tablist" aria-label="Usage period">
            {#each periods as item}
              <button
                type="button"
                role="tab"
                aria-selected={period === item.id}
                class:active={period === item.id}
                onclick={() => selectPeriod(item.id)}
              >{item.label}</button>
            {/each}
          </div>
          <button class="refresh" type="button" title="Refresh usage" aria-label="Refresh usage" onclick={() => { void refresh(period, true); void refreshQuota(true) }}>
            <Icon name="refresh-cw" size={12} />
          </button>
        </div>
      </header>

      {#if quotaLoading || (quotaSnapshot?.backends?.length ?? 0) > 0}
        <section class="quota-section" aria-label="Subscription quotas">
          {#if quotaLoading && !quotaSnapshot}
            <div class="quota-empty">Checking subscriptions…</div>
          {:else}
            <div class="quota-grid">
              {#each quotaSnapshot?.backends ?? [] as q (`${q.source}:${q.backend}`)}
                {@const meta = formatQuotaMeta(q)}
                <button
                  class="quota-card"
                  class:active={selectedBackend === q.backend}
                  type="button"
                  onclick={() => selectedBackend = selectedBackend === q.backend ? null : q.backend}
                >
                  <span class="quota-head">
                    <span class="quota-brand"><BackendIcon backendKey={q.backend} size={13} /><strong>{backendLabel(q.backend)}</strong></span>
                    {#if meta}<small class="quota-meta" title={meta}>{meta}</small>{/if}
                  </span>
                  <span class="quota-rows">
                    {#each q.windows as w (w.id)}
                      {@const compactReset = formatCompactReset(w.resets_at_ms, quotaNow, w.used_percent)}
                      {@const fullReset = formatResetCountdown(w.resets_at_ms, quotaNow, w.used_percent)}
                      <span
                        class="quota-row"
                        title={`${w.group ? w.group + ' · ' : ''}${w.label} · ${Math.round(w.remaining_percent)}% left${fullReset ? ' · resets ' + fullReset : ''}`}
                      >
                        <span class="quota-label">{compactQuotaLabel(q.backend, w.group, w.label)}</span>
                        <span class="quota-track"><i class={quotaSeverity(w.used_percent)} style={`width:${Math.max(2, Math.min(100, w.remaining_percent))}%`}></i></span>
                        <strong class={`quota-pct ${quotaSeverity(w.used_percent)}`}>{Math.round(w.remaining_percent)}%</strong>
                        <small class="quota-reset">{compactReset}</small>
                      </span>
                    {/each}
                  </span>
                </button>
              {/each}
            </div>
          {/if}
        </section>
      {/if}

      {#if error}
        <div class="state-message error"><Icon name="alert-triangle" size={14} />{error}</div>
      {:else if !snapshot && loading}
        <div class="state-message">Reading CLI histories…</div>
      {:else if snapshot}
        {#each snapshot.warnings ?? [] as warning}
          <div class="state-message error"><Icon name="alert-triangle" size={14} />{warning}</div>
        {/each}
        <div class="totals">
          <div class="total-primary">
            <span>Total · {filtered.totals.requests} reqs</span>
            <strong>{formatTokens(filtered.totals.total_tokens)}</strong>
          </div>
          <div class="total-cell"><span>Input</span><strong>{formatTokens(filtered.totals.input_tokens)}</strong></div>
          <div class="total-cell"><span>Output</span><strong>{formatTokens(filtered.totals.output_tokens)}</strong></div>
          <div class="total-cell"><span>Cached</span><strong>{formatTokens(filtered.totals.cached_tokens)}</strong></div>
        </div>

        <div class="cli-rail" aria-label="Usage by CLI">
          <button class="cli-total" class:active={!selectedBackend} onclick={() => selectedBackend = null}>All · {backendTotals.length} · {formatTokens(snapshot.totals.total_tokens)}</button>
          {#each backendTotals as item (item.backend)}
            <button class="cli-total" class:active={selectedBackend === item.backend} onclick={() => selectedBackend = selectedBackend === item.backend ? null : item.backend}>
              <BackendIcon backendKey={item.backend} size={14} />
              <span>{backendLabel(item.backend)}</span>
              <strong>{formatTokens(item.total_tokens)} · {item.sharePct.toFixed(0)}%</strong>
            </button>
          {/each}
        </div>

        <div class="history-visuals">
          <section class="trend" aria-label="Token usage over the last 30 days">
            <header><span>{selectedBackend ? backendLabel(selectedBackend) + " · " : ""}30-day curve</span><strong>{formatTokens(trendDays.reduce((sum, day) => sum + day.total_tokens, 0))}</strong></header>
            <svg viewBox="0 0 300 54" role="img" aria-label="Daily token usage curve">
              <line x1="0" y1="48" x2="300" y2="48"></line>
              <polygon points={`0,48 ${trendPoints} 300,48`}></polygon>
              <polyline points={trendPoints}></polyline>
            </svg>
            <footer><span>{trendDays[0]?.date.slice(5) ?? ''}</span><span>{trendDays.at(-1)?.date.slice(5) ?? ''}</span></footer>
          </section>
          <section class="heatmap" aria-label="Token usage heatmap over the last 12 weeks">
            <header><span>12-week heatmap</span><strong>Daily</strong></header>
            <div class="heat-grid">
              {#each heatmapDays as day (day.date)}
                <span
                  class="heat-cell level-{heatLevel(day.total_tokens)}"
                  title={`${day.date} · ${formatTokens(day.total_tokens)} tokens`}
                  aria-label={`${day.date}: ${day.total_tokens} tokens`}
                ></span>
              {/each}
            </div>
            <footer><span>12 weeks ago</span><span>Today</span></footer>
          </section>
        </div>

        <div class="model-heading">
          <span>CLI / model</span>
          <span>{filtered.rows.length} models <button class="view-mode" onclick={() => byBackend = !byBackend}>{byBackend ? "By Backend" : "Flat"}</button></span>
        </div>
        <div class="model-list" class:loading aria-busy={loading}>
          {#each groups as group (group.backend)}
          {#if group.backend}<button class="group-heading" onclick={() => selectedBackend = group.backend}><BackendIcon backendKey={group.backend} size={14}/>{backendLabel(group.backend)} · {group.modelCount} models · {group.sharePct.toFixed(0)}% <strong>{formatTokens(group.total_tokens)}</strong></button>{/if}
          {#each group.rows as row (`${row.source}:${row.backend}:${row.model}`)}
            <div class="model-row">
              <span class="backend-icon"><BackendIcon backendKey={row.backend} size={14} /></span>
              <span class="model-copy">
                <span class="model-name" title={row.model}><strong>{compactModelName(row.model)}</strong><small>{backendLabel(row.backend)} · {row.source === 'local' ? 'This Mac' : row.source}</small></span>
                <span class="usage-track"><i style={`width:${Math.max(2, row.total_tokens / maxTokens * 100)}%`}></i></span>
                <span class="token-detail">
                  {formatTokens(row.input_tokens)} in · {formatTokens(row.output_tokens)} out
                  {#if row.cached_tokens > 0} · {formatTokens(row.cached_tokens)} cached{/if} · {row.requests} reqs
                </span>
              </span>
              <span class="row-total"><strong>{formatTokens(row.total_tokens)}</strong><small>{group.total_tokens ? (100 * row.total_tokens / group.total_tokens).toFixed(0) : 0}%</small></span>
            </div>
          {/each}
          {/each}
          {#if !filtered.rows.length}<div class="empty-state">No model usage found for this period. <button onclick={() => selectedBackend = null}>All</button></div>{/if}
        </div>

        <footer class="panel-footer">
          <span>{snapshot.scanned_files} history files scanned</span>
          <span>Local + connected endpoints</span>
        </footer>
      {/if}
    </section>
  {/if}
</div>

<style>
  :global(html[data-window='model-monitor']),
  :global(html[data-window='model-monitor'] body),
  :global(html[data-window='model-monitor'] #app) {
    width: 100%; height: 100%; margin: 0; overflow: hidden; background: transparent !important;
  }
  .model-island {
    --bg-base: #050506; --bg-elevated: #000; --bg-hover: #1c1c1e; --bg-chip: #111113;
    --fg-primary: #f5f5f7; --fg-secondary: #c7c7cc; --fg-tertiary: #8e8e93;
    --bd-muted: #242426; --bd-default: #303033; --bd-strong: #3a3a3c;
    position: relative; width: 100%; height: 34px; padding-top: 0; margin: 0 auto; box-sizing: border-box;
    -webkit-app-region: no-drag; pointer-events: none; color: var(--fg-primary);
  }
  .model-island.expanded-surface { height: 100%; }
  .island-trigger {
    pointer-events: auto;
    width: var(--closed-width); height: var(--notch-height); grid-template-columns: 90px var(--notch-width) 90px;
    position: relative; z-index: 3; display: grid; align-items: center; margin: 0 auto; padding: 0;
    border: 0; border-radius: 0 0 14px 14px; background: #000; color: #f5f5f7; box-shadow: none; cursor: pointer;
    opacity: 0; transform: translateY(-100%);
    transition: background var(--t-fast), opacity var(--t-fast), transform var(--t-normal, 180ms);
  }
  .model-island.revealed .island-trigger { opacity: 1; transform: translateY(0); }
  .island-trigger:hover { background: #000; }
  .island-trigger:active { opacity: .88; }
  .island-trigger:focus-visible, button:focus-visible { outline: 2px solid var(--bd-focus); outline-offset: 2px; }
  .trigger-side { min-width: 0; height: 100%; display: flex; align-items: center; gap: 8px; padding: 0 9px; box-sizing: border-box; }
  .trigger-side > span:last-child { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .trigger-side strong { overflow: hidden; color: #f5f5f7; font: 650 9px/1 var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
  .trigger-side small { color: #8e8e93; font: 700 6px/1 var(--font-mono); letter-spacing: .1em; white-space: nowrap; }
  .trigger-left { justify-content: flex-end; text-align: right; }
  .trigger-right { justify-content: flex-start; text-align: left; }
  .trigger-right strong { color: var(--st-tokens); font-size: 10px; }
  .notch-gap { width: var(--notch-width); height: 100%; }
  .usage-panel {
    pointer-events: auto;
    box-sizing: border-box;
    --panel-closed-scale-x: .6; --panel-closed-scale-y: .06;
    position: absolute; top: 0; left: 50%; width: min(632px, calc(100vw - 24px)); max-height: calc(100vh - 14px);
    display: flex; flex-direction: column;
    transform: translateX(-50%);
    padding: calc(var(--notch-height) + 10px) 14px 12px; border: 0 solid var(--bd-strong); border-width: 0 1px 1px; border-radius: 0 0 18px 18px;
    background: #000; box-shadow: 0 6px 14px rgba(0,0,0,.28);
    z-index: 2; transform-origin: 50% 0;
    animation: island-unfold 360ms cubic-bezier(.2,.78,.22,1) both;
    will-change: transform, opacity;
    overflow: hidden;
  }
  .usage-panel.closing { pointer-events: none; animation: island-fold 300ms cubic-bezier(.45,0,.75,.2) both; }
  .panel-header, .quota-section, .totals, .cli-rail, .history-visuals, .model-heading, .panel-footer { flex: 0 0 auto; }
  .panel-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
  .header-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
  .header-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
  .eyebrow { color: var(--fg-tertiary); font: 700 8px var(--font-mono); letter-spacing: .12em; white-space: nowrap; }
  .panel-header h2 { margin: 0; font-size: 14px; line-height: 1.2; letter-spacing: -.02em; }
  .refresh { width: 24px; height: 24px; display: grid; place-items: center; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--fg-tertiary); cursor: pointer; }
  .refresh:hover { color: var(--fg-primary); background: var(--bg-hover); border-color: var(--bd-muted); }

  .period-tabs { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--bd-muted); border-radius: 7px; background: var(--bg-base); }
  .period-tabs button { padding: 3px 8px; border: 0; border-radius: 5px; background: transparent; color: var(--fg-tertiary); font: 10px var(--font-ui); cursor: pointer; }
  .period-tabs button.active { background: var(--bg-elevated); color: var(--fg-primary); box-shadow: var(--sh-sm); }

  .totals { display: grid; grid-template-columns: 1.35fr repeat(3, 1fr); border: 1px solid var(--bd-muted); border-radius: 9px; overflow: hidden; background: color-mix(in srgb, var(--bg-base) 64%, transparent); }
  .total-primary, .total-cell { min-width: 0; padding: 6px 9px; border-right: 1px solid var(--bd-muted); }
  .total-cell:last-child { border-right: 0; }
  .totals span { display: block; margin-bottom: 2px; color: var(--fg-tertiary); font: 8.5px var(--font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .totals strong { font: 650 11px var(--font-mono); }
  .total-primary strong { color: var(--st-tokens); font-size: 14px; letter-spacing: -.03em; }

  .cli-rail { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin: 7px 0 8px; }
  .cli-total { flex: 0 1 auto; display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px; border: 1px solid var(--bd-muted); border-radius: 7px; background: var(--bg-chip); color: var(--fg-primary); font: 10px var(--font-ui); cursor: pointer; }
  .cli-total:hover { border-color: var(--bd-strong); background: var(--bg-hover); }
  .cli-total.active { border-color: var(--st-tokens); }
  .cli-total span { font-size: 10px; color: var(--fg-secondary); white-space: nowrap; }
  .cli-total strong { font: 600 9.5px var(--font-mono); color: var(--fg-primary); }

  .history-visuals { display: grid; grid-template-columns: 1.12fr .88fr; gap: 10px; margin: 0 0 8px; }
  .history-visuals section { min-width: 0; }
  .history-visuals header, .history-visuals footer { display: flex; align-items: center; justify-content: space-between; color: var(--fg-tertiary); font: 8px var(--font-mono); }
  .history-visuals header { margin-bottom: 3px; text-transform: uppercase; letter-spacing: .07em; }
  .history-visuals header strong { color: var(--fg-secondary); font-weight: 600; }
  .history-visuals footer { margin-top: 2px; }
  .trend svg { display: block; width: 100%; height: 42px; overflow: visible; }
  .trend line { stroke: var(--bd-muted); stroke-width: 1; }
  .trend polygon { fill: color-mix(in srgb, var(--st-info) 10%, transparent); }
  .trend polyline { fill: none; stroke: var(--st-info); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
  .heat-grid { height: 42px; display: grid; grid-template-rows: repeat(7, 5px); grid-auto-flow: column; grid-auto-columns: 5px; align-content: center; justify-content: space-between; gap: 1px; }
  .heat-cell { display: block; border-radius: 1px; background: var(--bd-muted); }
  .heat-cell.level-1 { background: color-mix(in srgb, var(--st-tokens) 24%, var(--bd-muted)); }
  .heat-cell.level-2 { background: color-mix(in srgb, var(--st-tokens) 45%, var(--bd-muted)); }
  .heat-cell.level-3 { background: color-mix(in srgb, var(--st-tokens) 68%, var(--bd-muted)); }
  .heat-cell.level-4 { background: var(--st-tokens); }

  .model-heading { display: flex; align-items: center; justify-content: space-between; padding: 0 2px 4px; color: var(--fg-tertiary); font: 8.5px var(--font-mono); text-transform: uppercase; letter-spacing: .08em; }
  .model-list { flex: 1 1 auto; min-height: 72px; max-height: 240px; overflow-y: auto; border-top: 1px solid var(--bd-muted); transition: opacity var(--t-fast); }
  .model-list.loading { opacity: .55; }
  .model-row { display: grid; grid-template-columns: 22px minmax(0,1fr) auto; gap: 8px; align-items: center; min-height: 40px; padding: 5px 4px; border-bottom: 1px solid var(--bd-muted); }
  .backend-icon { width: 22px; height: 22px; display: grid; place-items: center; border-radius: 6px; background: var(--bg-chip); }
  .model-copy { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .model-name { min-width: 0; display: flex; align-items: baseline; gap: 6px; }
  .model-name strong { min-width: 0; overflow: hidden; color: var(--fg-primary); font: 600 10.5px var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
  .model-name small { min-width: 0; max-width: 44%; overflow: hidden; color: var(--fg-tertiary); font-size: 8.5px; text-overflow: ellipsis; white-space: nowrap; }
  .usage-track { height: 2px; overflow: hidden; border-radius: 2px; background: var(--bd-muted); }
  .usage-track i { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--st-info), var(--st-tokens)); }
  .token-detail { overflow: hidden; color: var(--fg-tertiary); font: 8px var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
  .row-total { display: flex; flex-direction: column; align-items: flex-end; gap: 1px; }
  .row-total strong { color: var(--fg-primary); font: 650 10.5px var(--font-mono); }
  .row-total small { color: var(--fg-tertiary); font: 8px var(--font-mono); }
  .empty-state, .state-message { min-height: 64px; display: flex; align-items: center; justify-content: center; gap: 7px; color: var(--fg-tertiary); font-size: 11px; }
  .state-message.error { color: var(--st-err); }
  .panel-footer { display: flex; justify-content: space-between; gap: 12px; padding-top: 7px; color: var(--fg-tertiary); font: 8.5px var(--font-mono); }

  @keyframes island-unfold {
    0% {
      opacity: 0;
      transform: translateX(-50%) scale(var(--panel-closed-scale-x), var(--panel-closed-scale-y));
      border-radius: 0 0 14px 14px;
    }
    24% { opacity: .18; }
    72% { opacity: 1; transform: translateX(-50%) scale(1.008, 1.012); }
    100% { opacity: 1; transform: translateX(-50%) scale(1); border-radius: 0 0 18px 18px; }
  }
  @keyframes island-fold {
    0% { opacity: 1; transform: translateX(-50%) scale(1); border-radius: 0 0 18px 18px; }
    24% { opacity: 1; transform: translateX(-50%) scale(1.004, .996); }
    72% { opacity: .2; }
    100% {
      opacity: 0;
      transform: translateX(-50%) scale(var(--panel-closed-scale-x), var(--panel-closed-scale-y));
      border-radius: 0 0 14px 14px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .usage-panel, .usage-panel.closing { animation: none; }
    .island-trigger { transition: none; }
  }
  .quota-section { margin-bottom: 8px; }
  .quota-empty { color: var(--fg-tertiary); font: 9.5px var(--font-mono); padding: 2px 2px 4px; }
  .quota-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(176px, 1fr)); gap: 6px; align-items: stretch; }
  .quota-card {
    display: flex; flex-direction: column; justify-content: flex-start; align-items: stretch; gap: 5px;
    min-width: 0; padding: 7px 8px; text-align: left; cursor: pointer;
    border: 1px solid var(--bd-muted); border-radius: 9px; background: var(--bg-chip); color: var(--fg-primary);
    transition: border-color var(--t-fast), background var(--t-fast);
  }
  .quota-card:hover { border-color: var(--bd-strong); background: var(--bg-hover); }
  .quota-card.active { border-color: var(--st-tokens); }
  .quota-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
  .quota-brand { display: inline-flex; align-items: center; gap: 5px; min-width: 0; font-size: 10.5px; }
  .quota-brand strong { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .quota-meta { color: var(--fg-tertiary); font: 8.5px var(--font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .quota-rows { display: flex; flex-direction: column; gap: 4px; }
  .quota-row { display: grid; grid-template-columns: 50px minmax(24px, 1fr) 27px 32px; align-items: center; gap: 4px; min-width: 0; }
  .quota-label { color: var(--fg-secondary); font: 9px/1 var(--font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .quota-track { display: block; height: 4px; border-radius: 99px; background: var(--bd-muted); overflow: hidden; }
  .quota-track i { display: block; height: 100%; border-radius: inherit; background: #48b789; }
  .quota-track i.warn { background: #e4a43b; }
  .quota-track i.crit { background: #ea6262; }
  .quota-pct { text-align: right; font: 650 9px/1 var(--font-mono); color: var(--fg-primary); }
  .quota-pct.warn { color: #e4a43b; }
  .quota-pct.crit { color: #ea6262; }
  .quota-reset { text-align: right; color: var(--fg-tertiary); font: 8px/1 var(--font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .group-heading, .view-mode { background: var(--bg-chip); color: var(--fg-secondary); border: 1px solid var(--bd-muted); border-radius: 6px; cursor: pointer; padding: 3px 7px; font-size: 9px; }
  .group-heading { display: flex; align-items: center; gap: 5px; width: 100%; margin-top: 3px; font-size: 9.5px; }
  .group-heading strong { margin-left: auto; font-family: var(--font-mono); color: var(--fg-primary); }
</style>
