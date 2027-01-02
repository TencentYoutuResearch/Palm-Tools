// Unified Airy Glass (Option B) Pre-blurred Static Poster Slice controller for BOTH static image and dynamic video wallpapers.
// - One-shot 1/4-resolution (longest edge <= 900px) offscreen Canvas pre-blur at blur(10px) saturate(115%) (0% per-frame GPU blur, zero rAF capture loop).
// - Samples 64 pixels across 4 zones (left / top / bottom / card) right after drawing outCanvas to publish adaptive unitless --kode-glass-boost-* vars on body
//   (0 on normal wallpapers, ramping smoothly up to +0.28 on anti-polarity extreme frames; synced live on theme toggle without re-rendering).
// - Publishes --kode-glass-blurred-poster, --kode-gp-vw, --kode-gp-vh on body and syncs local --kode-gp-x / --kode-gp-y
//   for BOTH fixed chrome (left floating sidebar, topbar left/right islands, bottom composer) and overlapping floating surfaces
//   (session panel, subagents dock, menus, trays, popovers, drawers, modals, docked & floating rightbar panes) on mount / ResizeObserver / panel open-close / wallpaper switch
//   (never on message scroll). Excludes .kode-bot-settings[data-partner-workbench="b"] and .kode-import-dialog.
// - Generates the exact same blurred poster for static image wallpapers (via --kode-scene-image) and dynamic video wallpapers (via poster / first frame)
//   so static and motion scenes share 100% unified material appearance.
// - Strictly revokes ObjectURLs on replacement, stale async completion, and dispose; falls back cleanly on tainted CORS canvas.
export function createGlassBackdrop(env = {}) {
  const DEFAULT_BLUR_PX = 10
  const DEFAULT_SATURATE_PCT = 115
  const DEFAULT_RESIZE_DEBOUNCE_MS = 150
  const MIN_CANVAS_EDGE = 32
  const MAX_CANVAS_LONGEST_EDGE = 900
  const BOOST_DARK_THRESHOLD = 0.48
  const BOOST_LIGHT_THRESHOLD = 0.52
  const BOOST_MAX = 0.28
  const BOOST_RAMP_SPAN = 0.5
  const BOOST_ZONES = Object.freeze({
    left: Object.freeze({ x0: 0.02, x1: 0.22, y0: 0.05, y1: 0.95 }),
    top: Object.freeze({ x0: 0.18, x1: 0.96, y0: 0.02, y1: 0.14 }),
    bottom: Object.freeze({ x0: 0.22, x1: 0.88, y0: 0.76, y1: 0.96 }),
    card: Object.freeze({ x0: 0.15, x1: 0.95, y0: 0.15, y1: 0.85 }),
  })
  const BOOST_PROP_NAMES = Object.freeze([
    ['left', '--kode-glass-boost-left'],
    ['top', '--kode-glass-boost-top'],
    ['bottom', '--kode-glass-boost-bottom'],
    ['card', '--kode-glass-boost-card'],
  ])
  const STATIC_SCENE_SELECTOR = '[data-conversation-content][data-kode-scene]:not([data-kode-scene-motion]), .kode-pa-chat-panel[data-kode-scene]:not([data-kode-scene-motion])'
  const ANY_SCENE_SELECTOR = '[data-conversation-content][data-kode-scene], .kode-pa-chat-panel[data-kode-scene]'

  // Fixed Chrome + L1 Overlap floating surfaces that sync per-element --kode-gp-x / --kode-gp-y.
  // Explicitly excludes .kode-bot-settings[data-partner-workbench="b"] and .kode-import-dialog,
  // and keeps PR #485 :where(:not(.kode-bot-settings *)) isolation for partner-settings popovers.
  const DYNAMIC_PANEL_SELECTORS = [
    '[data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]',
    '.kode-pg-island.kode-pg-left',
    '.kode-pg-tools',
    '[data-composer-seat] [data-composer-card]',
    '.kode-remote-composer-card',
    '.kode-pa-composer-shell',
    'aside[data-session-panel]',
    '[data-chat-aside] [data-session-panel]',
    '.kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"]',
    '.kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]',
    'div[data-menu-material]',
    '.kode-subagents-pill',
    '.kode-subagents-panel',
    'button[class$="_toBottom"]',
    '.kode-pa-to-bottom',
    '.kode-goal-panel',
    '.kode-preview .kode-preview-glass',
    '.kode-bot-settings-topbar:where(:not(.kode-bot-settings *))',
    '[role="tooltip"][class$="_preview"]',
    'button[class*="_arrowLeft"]',
    'button[class*="_arrowRight"]',
    '.kode-image-viewer-close',
    '.kode-image-viewer-toolbar',
    '.kode-bot-popover',
    '.kode-voice-capsule',
    '.kode-notch-cli-popover:where(:not(.kode-bot-settings *))',
    '.kode-scope-popover:where(:not(.kode-bot-settings *))',
    '.kode-del-floating-popover:where(:not(.kode-bot-settings *))',
    '.kode-digest-popover',
    '.kode-memory-git-popover',
    '.kode-memory-more-menu',
    '.kode-memory-ref-preview',
    '.kode-pa-mention-popover',
    '.kode-pa-readonly-dialog',
    '.kode-memory-batch-bar.is-floating',
    '.kode-audit-select-bar',
    '.kode-settings-panel',
    '[data-shortcut-modal="settings"]',
    '[role="dialog"][class$="_dialog"]:not(.kode-import-dialog)',
    '.kode-activity-drawer',
    '.kode-unified-detail',
    '.kode-partner-pa-popover',
    '.kode-inbox-drawer',
    '[data-approval-key] > [class*="_card"]',
    '[data-plan-review-key] > [class*="_card"]',
    '[data-question-key] > [class*="_card"]',
    'aside[data-front][class*="_card"]',
    '[data-sidebar-right-panel="push"] [data-dockkit-host="dock"] > [data-dockkit-pane]',
    '[data-dockkit-float]',
  ]
  const DYNAMIC_PANEL_UNION_SELECTOR = DYNAMIC_PANEL_SELECTORS.join(',')

  function extractSceneImageUrl(el, win) {
    if (!el) return null
    let raw = ''
    try {
      raw = el.style?.getPropertyValue?.('--kode-scene-image') || ''
    } catch {}
    if (!raw) {
      try {
        const view = win ?? el.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
        raw = view?.getComputedStyle?.(el)?.getPropertyValue?.('--kode-scene-image') || ''
      } catch {}
    }
    const trimmed = String(raw || '').trim()
    if (!trimmed || trimmed === 'none') return null
    const m = /^url\(\s*([\s\S]*?)\s*\)$/i.exec(trimmed)
    if (!m) return null
    const inner = m[1].trim()
    if (!inner || inner === 'none') return null
    if (inner.startsWith('"') && inner.endsWith('"')) {
      try { return JSON.parse(inner) } catch { return inner.slice(1, -1) }
    }
    if (inner.startsWith("'") && inner.endsWith("'")) {
      return inner.slice(1, -1).replace(/\\'/g, "'")
    }
    return inner
  }

  function nodeMatchesOrContainsPanel(node) {
    if (!node || node.nodeType !== 1) return false
    if (typeof node.hasAttribute === 'function' && node.hasAttribute('data-document-portal')) return true
    if (typeof node.matches !== 'function') return true
    try {
      if (node.matches('[data-document-portal]')) return true
      if (node.matches(DYNAMIC_PANEL_UNION_SELECTOR)) return true
      if (typeof node.querySelector === 'function' && node.querySelector(DYNAMIC_PANEL_UNION_SELECTOR)) return true
    } catch {
      return true
    }
    return false
  }

  function mutationsAffectPanels(records) {
    if (!Array.isArray(records) || !records.length) return true
    for (const rec of records) {
      if (!rec) continue
      if (rec.type === 'attributes') return true
      const target = rec.target
      if (target && typeof target.closest === 'function') {
        try {
          if (target.closest('[contenteditable="true"], [data-chat-flow]')) continue
        } catch {}
      }
      if (rec.addedNodes) {
        for (const node of rec.addedNodes) {
          if (nodeMatchesOrContainsPanel(node)) return true
        }
      }
      if (rec.removedNodes) {
        for (const node of rec.removedNodes) {
          if (nodeMatchesOrContainsPanel(node)) return true
        }
      }
    }
    return false
  }

  function computeCoverCrop(srcW, srcH, dstW, dstH) {
    if (!(srcW > 0 && srcH > 0 && dstW > 0 && dstH > 0)) {
      return { sx: 0, sy: 0, sw: 0, sh: 0 }
    }
    const srcAspect = srcW / srcH
    const dstAspect = dstW / dstH
    if (srcAspect > dstAspect) {
      const sw = srcH * dstAspect
      return { sx: (srcW - sw) / 2, sy: 0, sw, sh: srcH }
    }
    const sh = srcW / dstAspect
    return { sx: 0, sy: (srcH - sh) / 2, sw: srcW, sh }
  }

  function computeSnapshotSize(viewW, viewH) {
    const w = Number(viewW) > 0 ? Number(viewW) : 1280
    const h = Number(viewH) > 0 ? Number(viewH) : 800
    const scale = Math.min(0.25, MAX_CANVAS_LONGEST_EDGE / Math.max(w, h))
    return {
      width: Math.max(MIN_CANVAS_EDGE, Math.round(w * scale)),
      height: Math.max(MIN_CANVAS_EDGE, Math.round(h * scale)),
    }
  }

  function computePanelOffsetVars(sceneRect, panelRect) {
    if (!sceneRect || !panelRect || !(sceneRect.width > 0) || !(sceneRect.height > 0)) {
      return null
    }
    return {
      x: Math.round((sceneRect.left - panelRect.left) * 10) / 10,
      y: Math.round((sceneRect.top - panelRect.top) * 10) / 10,
      vw: Math.round(sceneRect.width * 10) / 10,
      vh: Math.round(sceneRect.height * 10) / 10,
    }
  }

  function isSecurityError(error) {
    if (!error) return false
    const name = String(error.name || '')
    const message = String(error.message || '')
    return name === 'SecurityError' || /tainted|cross-origin|security/i.test(message)
  }

  function resolveSourceSize(source) {
    if (!source) return { width: 0, height: 0 }
    const width = Number(source.videoWidth || source.naturalWidth || source.width || 0)
    const height = Number(source.videoHeight || source.naturalHeight || source.height || 0)
    return { width, height }
  }

  function makeCanvas(doc, createCanvas, width, height) {
    const canvas = typeof createCanvas === 'function'
      ? createCanvas(width, height)
      : doc?.createElement?.('canvas')
    if (!canvas) return null
    canvas.width = width
    canvas.height = height
    return canvas
  }

  function drawEdgeClampedWork(workCanvas, source, crop, cw, ch, pad) {
    const wctx = workCanvas.getContext?.('2d')
    if (!wctx) return false
    wctx.imageSmoothingEnabled = true
    if ('imageSmoothingQuality' in wctx) wctx.imageSmoothingQuality = 'high'
    wctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, pad, pad, cw, ch)
    // Clamp-extend 1px border strips outward so Gaussian blur never pulls dark/transparent edges inward.
    wctx.drawImage(workCanvas, pad, pad, cw, 1, pad, 0, cw, pad)
    wctx.drawImage(workCanvas, pad, pad + ch - 1, cw, 1, pad, pad + ch, cw, pad)
    wctx.drawImage(workCanvas, pad, 0, 1, ch + pad * 2, 0, 0, pad, ch + pad * 2)
    wctx.drawImage(workCanvas, pad + cw - 1, 0, 1, ch + pad * 2, pad + cw, 0, pad, ch + pad * 2)
    return true
  }

  function drawTwoStepDownscaleBlur(ctx, source, crop, cw, ch, doc, createCanvas) {
    const tinyW = Math.max(8, Math.round(cw / 4))
    const tinyH = Math.max(8, Math.round(ch / 4))
    const step1 = makeCanvas(doc, createCanvas, tinyW, tinyH)
    const s1ctx = step1?.getContext?.('2d')
    if (!step1 || !s1ctx) {
      ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cw, ch)
      return
    }
    s1ctx.imageSmoothingEnabled = true
    if ('imageSmoothingQuality' in s1ctx) s1ctx.imageSmoothingQuality = 'high'
    s1ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, tinyW, tinyH)
    ctx.imageSmoothingEnabled = true
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(step1, 0, 0, tinyW, tinyH, 0, 0, cw, ch)
  }

  function canvasToBlobUrl(canvas, urlApi) {
    return new Promise(resolve => {
      if (!canvas || typeof urlApi?.createObjectURL !== 'function') {
        resolve({ ok: false, tainted: false, reason: 'no-url-api' })
        return
      }
      const finishBlob = blob => {
        if (!blob) {
          resolve({ ok: false, tainted: false, reason: 'empty-blob' })
          return
        }
        try {
          const objectUrl = urlApi.createObjectURL(blob)
          resolve({ ok: true, objectUrl })
        } catch (error) {
          resolve({ ok: false, tainted: isSecurityError(error), reason: error?.name || 'object-url-error' })
        }
      }
      try {
        if (typeof canvas.toBlob === 'function') {
          canvas.toBlob(blob => {
            if (blob) {
              finishBlob(blob)
              return
            }
            try {
              canvas.toBlob(finishBlob)
            } catch (error) {
              resolve({ ok: false, tainted: isSecurityError(error), reason: error?.name || 'to-blob-error' })
            }
          }, 'image/jpeg', 0.86)
          return
        }
        resolve({ ok: false, tainted: false, reason: 'no-to-blob' })
      } catch (error) {
        resolve({ ok: false, tainted: isSecurityError(error), reason: error?.name || 'to-blob-throw' })
      }
    })
  }

  function sampleCanvasZoneLuma(ctx, width, height) {
    if (!ctx || typeof ctx.getImageData !== 'function' || !(width > 0 && height > 0)) return null
    let data = null
    try {
      const imageData = ctx.getImageData(0, 0, width, height)
      data = imageData?.data ?? null
    } catch {
      return null
    }
    if (!data || data.length < width * height * 4) return null
    const stats = {}
    const grid = 4
    for (const [zone, bounds] of Object.entries(BOOST_ZONES)) {
      const values = []
      for (let iy = 0; iy < grid; iy += 1) {
        const fy = bounds.y0 + ((iy + 0.5) / grid) * (bounds.y1 - bounds.y0)
        const py = Math.min(height - 1, Math.max(0, Math.floor(fy * height)))
        for (let ix = 0; ix < grid; ix += 1) {
          const fx = bounds.x0 + ((ix + 0.5) / grid) * (bounds.x1 - bounds.x0)
          const px = Math.min(width - 1, Math.max(0, Math.floor(fx * width)))
          const offset = (py * width + px) * 4
          const r = data[offset] ?? 0
          const g = data[offset + 1] ?? 0
          const b = data[offset + 2] ?? 0
          values.push((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255)
        }
      }
      values.sort((a, b) => a - b)
      const n = values.length
      const p10Idx = Math.max(0, Math.floor(0.1 * (n - 1)))
      const p90Idx = Math.min(n - 1, Math.ceil(0.9 * (n - 1)))
      stats[zone] = {
        p10: Math.round(values[p10Idx] * 10000) / 10000,
        p90: Math.round(values[p90Idx] * 10000) / 10000,
      }
    }
    return stats
  }

  function computeGlassBoosts(zoneLuma, isDark) {
    const out = { left: 0, top: 0, bottom: 0, card: 0 }
    if (!zoneLuma || typeof zoneLuma !== 'object') return out
    for (const [zone] of BOOST_PROP_NAMES) {
      const entry = zoneLuma[zone]
      if (!entry) continue
      let raw = 0
      if (isDark) {
        const p90 = Number(entry.p90)
        if (Number.isFinite(p90) && p90 > BOOST_DARK_THRESHOLD) {
          raw = Math.min(BOOST_MAX, ((p90 - BOOST_DARK_THRESHOLD) / BOOST_RAMP_SPAN) * BOOST_MAX)
        }
      } else {
        const p10 = Number(entry.p10)
        if (Number.isFinite(p10) && p10 < BOOST_LIGHT_THRESHOLD) {
          raw = Math.min(BOOST_MAX, ((BOOST_LIGHT_THRESHOLD - p10) / BOOST_RAMP_SPAN) * BOOST_MAX)
        }
      }
      out[zone] = Math.round(raw * 1000) / 1000
    }
    return out
  }

  async function capturePreblurredSnapshot({
    source,
    width,
    height,
    blurPx = DEFAULT_BLUR_PX,
    saturatePct = DEFAULT_SATURATE_PCT,
    doc = env.document ?? (typeof document !== 'undefined' ? document : null),
    urlApi = env.URL ?? (typeof URL !== 'undefined' ? URL : null),
    createCanvas = env.createCanvas,
  } = {}) {
    const srcSize = resolveSourceSize(source)
    if (!(srcSize.width > 0 && srcSize.height > 0)) {
      return { ok: false, tainted: false, reason: 'empty-source' }
    }
    const viewW = Number(width) > 0 ? Number(width) : srcSize.width
    const viewH = Number(height) > 0 ? Number(height) : srcSize.height
    const { width: cw, height: ch } = computeSnapshotSize(viewW, viewH)
    const outCanvas = makeCanvas(doc, createCanvas, cw, ch)
    const ctx = outCanvas?.getContext?.('2d')
    if (!outCanvas || !ctx) {
      return { ok: false, tainted: false, reason: 'no-canvas-context' }
    }
    const crop = computeCoverCrop(srcSize.width, srcSize.height, cw, ch)
    try {
      const supportsFilter = typeof ctx.filter === 'string'
      if (supportsFilter) {
        const pad = Math.max(12, Math.ceil(blurPx * 2))
        const workCanvas = makeCanvas(doc, createCanvas, cw + pad * 2, ch + pad * 2)
        if (workCanvas && drawEdgeClampedWork(workCanvas, source, crop, cw, ch, pad)) {
          ctx.filter = `blur(${blurPx}px) saturate(${saturatePct}%)`
          ctx.drawImage(workCanvas, -pad, -pad)
          ctx.filter = 'none'
        } else {
          ctx.filter = `blur(${blurPx}px) saturate(${saturatePct}%)`
          ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cw, ch)
          ctx.filter = 'none'
        }
      } else {
        drawTwoStepDownscaleBlur(ctx, source, crop, cw, ch, doc, createCanvas)
      }
    } catch (error) {
      return { ok: false, tainted: isSecurityError(error), reason: error?.name || 'draw-error' }
    }
    const zoneLuma = sampleCanvasZoneLuma(ctx, cw, ch)
    const encoded = await canvasToBlobUrl(outCanvas, urlApi)
    if (!encoded.ok) return encoded
    return { ok: true, objectUrl: encoded.objectUrl, width: cw, height: ch, zoneLuma }
  }

  function queryDynamicPanels(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return []
    try {
      return [...doc.querySelectorAll(DYNAMIC_PANEL_UNION_SELECTOR)]
    } catch {
      const found = new Set()
      for (const selector of DYNAMIC_PANEL_SELECTORS) {
        try {
          for (const el of doc.querySelectorAll(selector)) found.add(el)
        } catch {}
      }
      return [...found]
    }
  }

  const BACKDROP_EXCLUDED_SELECTOR = '.kode-bot-settings[data-partner-workbench="b"], .kode-bot-settings, .kode-import-dialog'

  function isExcludedFromBackdrop(el) {
    if (!el) return true
    if (typeof el.closest === 'function') {
      try {
        if (el.closest(BACKDROP_EXCLUDED_SELECTOR)) return true
      } catch {}
    }
    return false
  }

  function syncDynamicPanelOffsets(sceneRoot, panels, cache, bodyEl) {
    if (!sceneRoot || typeof sceneRoot.getBoundingClientRect !== 'function') return 0
    const sceneRect = sceneRoot.getBoundingClientRect()
    if (!(sceneRect && sceneRect.width > 0 && sceneRect.height > 0)) return 0
    const vw = `${Math.round(sceneRect.width * 10) / 10}px`
    const vh = `${Math.round(sceneRect.height * 10) / 10}px`
    const body = bodyEl ?? sceneRoot.ownerDocument?.body ?? null
    if (body?.style) {
      if (body.style.getPropertyValue('--kode-gp-vw') !== vw) body.style.setProperty('--kode-gp-vw', vw)
      if (body.style.getPropertyValue('--kode-gp-vh') !== vh) body.style.setProperty('--kode-gp-vh', vh)
    }
    const list = Array.isArray(panels) ? panels : queryDynamicPanels(sceneRoot.ownerDocument)
    // Batch all geometry reads before style writes to avoid forced synchronous layout thrashing.
    const updates = []
    for (const el of list) {
      if (!el || isExcludedFromBackdrop(el) || typeof el.getBoundingClientRect !== 'function' || !el.style) continue
      const panelRect = el.getBoundingClientRect()
      if (!(panelRect && panelRect.width > 0 && panelRect.height > 0)) continue
      const vars = computePanelOffsetVars(sceneRect, panelRect)
      if (!vars) continue
      const sig = `${vars.x}|${vars.y}`
      if (cache && cache.get(el) === sig) continue
      updates.push([el, vars, sig])
    }
    for (const [el, vars, sig] of updates) {
      el.style.setProperty('--kode-gp-x', `${vars.x}px`)
      el.style.setProperty('--kode-gp-y', `${vars.y}px`)
      if (cache) cache.set(el, sig)
    }
    return updates.length
  }

  // Track active controllers per body in recency order so disposing one controller never clears another live controller's body attributes.
  const activeBodyOwners = new Map()
  // Track live explicit (caller-owned) controllers per body so the automatic static-scene watcher yields while an explicit controller owns the body.
  const explicitControllersByBody = new Map()
  const staticWatcherCallbacksByBody = new Map()

  function notifyStaticWatchers(targetBody, { immediate = false } = {}) {
    if (!targetBody) return
    const set = staticWatcherCallbacksByBody.get(targetBody)
    if (!set) return
    for (const entry of [...set]) {
      try {
        if (immediate && typeof entry.immediate === 'function') entry.immediate()
        else if (typeof entry.deferred === 'function') entry.deferred()
      } catch {}
    }
  }

  function hasExplicitController(targetBody) {
    if (!targetBody) return false
    const set = explicitControllersByBody.get(targetBody)
    return Boolean(set && set.size > 0)
  }

  function writeBodyBoosts(targetBody, zoneLuma) {
    if (!targetBody?.style) return
    const isDark = Boolean(targetBody.hasAttribute?.('data-ds-dark-theme'))
    const boosts = computeGlassBoosts(zoneLuma, isDark)
    for (const [zone, prop] of BOOST_PROP_NAMES) {
      const next = String(boosts[zone])
      if (targetBody.style.getPropertyValue?.(prop) !== next) {
        targetBody.style.setProperty?.(prop, next)
      }
    }
  }

  function clearBodyBoosts(targetBody) {
    if (!targetBody?.style) return
    for (const [, prop] of BOOST_PROP_NAMES) {
      targetBody.style.removeProperty?.(prop)
    }
  }

  function writeBodyGlass(targetBody, mode, { objectUrl = null, posterUrl = null, zoneLuma = null } = {}) {
    if (!targetBody) return
    if (mode === 'snapshot' && objectUrl) {
      targetBody.style?.setProperty?.('--kode-glass-blurred-poster', `url(${JSON.stringify(objectUrl)})`)
      targetBody.style?.removeProperty?.('--kode-glass-fallback-poster')
      targetBody.setAttribute?.('data-kode-scene-glass', 'snapshot')
      writeBodyBoosts(targetBody, zoneLuma)
      return
    }
    targetBody.style?.removeProperty?.('--kode-glass-blurred-poster')
    clearBodyBoosts(targetBody)
    if (mode === 'fallback') {
      if (posterUrl) targetBody.style?.setProperty?.('--kode-glass-fallback-poster', `url(${JSON.stringify(posterUrl)})`)
      else targetBody.style?.removeProperty?.('--kode-glass-fallback-poster')
      targetBody.setAttribute?.('data-kode-scene-glass', 'fallback')
    } else {
      targetBody.style?.removeProperty?.('--kode-glass-fallback-poster')
      targetBody.style?.removeProperty?.('--kode-gp-vw')
      targetBody.style?.removeProperty?.('--kode-gp-vh')
      targetBody.removeAttribute?.('data-kode-scene-glass')
    }
  }

  function latestActiveOwnerForBody(targetBody) {
    let latest = null
    for (const entry of activeBodyOwners.values()) {
      if (entry.body === targetBody) latest = entry
    }
    return latest
  }

  function createController({
    root,
    doc = root?.ownerDocument ?? env.document ?? (typeof document !== 'undefined' ? document : null),
    win = doc?.defaultView ?? env.window ?? (typeof window !== 'undefined' ? window : null),
    urlApi = env.URL ?? win?.URL ?? (typeof URL !== 'undefined' ? URL : null),
    createCanvas = env.createCanvas,
    ImageCtor = env.Image ?? win?.Image ?? (typeof Image !== 'undefined' ? Image : null),
    resizeDebounceMs = DEFAULT_RESIZE_DEBOUNCE_MS,
    _internal = false,
  } = {}) {
    let disposed = false
    let generation = 0
    let currentObjectUrl = null
    let currentMode = 'idle'
    let syncRafId = 0
    let resizeTimer = 0
    let resizeObserver = null
    let mutationObserver = null
    let asideObserver = null
    let portalObserver = null
    let seatObserver = null
    let toolsObserver = null
    let settingsObserver = null
    let rightbarObserver = null
    let observedNodes = new Set()
    let observedAside = null
    let observedSeat = null
    let observedTools = null
    let observedSettings = null
    let observedRightbar = null
    let onRightbarTransitionEnd = null
    let onWindowResize = null
    const rectCache = new WeakMap()
    const ownerToken = {}
    const body = doc?.body ?? null

    if (!_internal && body) {
      let set = explicitControllersByBody.get(body)
      if (!set) {
        set = new Set()
        explicitControllersByBody.set(body, set)
      }
      set.add(ownerToken)
      notifyStaticWatchers(body, { immediate: true })
    }

    function revokeCurrent() {
      if (!currentObjectUrl) return
      const stale = currentObjectUrl
      currentObjectUrl = null
      try {
        urlApi?.revokeObjectURL?.(stale)
      } catch {}
    }

    function applyBodyMode(mode, { objectUrl = null, posterUrl = null, zoneLuma = null } = {}) {
      currentMode = mode
      if ((mode === 'snapshot' && objectUrl) || mode === 'fallback') {
        activeBodyOwners.delete(ownerToken)
        activeBodyOwners.set(ownerToken, { body, mode, objectUrl, posterUrl, zoneLuma })
        writeBodyGlass(body, mode, { objectUrl, posterUrl, zoneLuma })
        root?.setAttribute?.('data-kode-scene-glass', mode)
        return
      }
      activeBodyOwners.delete(ownerToken)
      root?.removeAttribute?.('data-kode-scene-glass')
      const remaining = latestActiveOwnerForBody(body)
      if (remaining) {
        writeBodyGlass(body, remaining.mode, remaining)
      } else {
        writeBodyGlass(body, 'idle')
      }
    }

    function observeAsideContainer() {
      if (!root) return
      const MO = win?.MutationObserver ?? (typeof MutationObserver === 'function' ? MutationObserver : null)
      const aside = root.querySelector?.('[data-chat-aside]') ?? null
      if (aside !== observedAside) {
        asideObserver?.disconnect?.()
        observedAside = aside
        if (aside && typeof MO === 'function') {
          if (!asideObserver) {
            asideObserver = new MO(() => {
              scheduleSyncPanels()
            })
          }
          try {
            asideObserver.observe(aside, { childList: true, subtree: true })
          } catch {}
        }
      }
      const seat = root.querySelector?.('[data-composer-seat]') ?? null
      if (seat !== observedSeat) {
        seatObserver?.disconnect?.()
        observedSeat = seat
        if (seat && typeof MO === 'function') {
          if (!seatObserver) {
            seatObserver = new MO(records => {
              if (mutationsAffectPanels(records)) scheduleSyncPanels()
            })
          }
          try {
            seatObserver.observe(seat, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['data-open', 'open'],
            })
          } catch {}
        }
      }
      const phase = root.closest?.('[data-phase]') ?? null
      const tools = phase?.querySelector?.('.kode-pg-tools') ?? doc?.querySelector?.('.kode-pg-tools') ?? null
      if (tools !== observedTools) {
        toolsObserver?.disconnect?.()
        observedTools = tools
        if (tools && typeof MO === 'function') {
          if (!toolsObserver) {
            toolsObserver = new MO(records => {
              if (mutationsAffectPanels(records)) scheduleSyncPanels()
            })
          }
          try {
            toolsObserver.observe(tools, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['data-tray-open', 'data-utilities-open'],
            })
          } catch {}
        }
      }
      const settingsPanel = doc?.querySelector?.('.kode-settings-panel, [data-shortcut-modal="settings"]') ?? null
      if (settingsPanel !== observedSettings) {
        settingsObserver?.disconnect?.()
        observedSettings = settingsPanel
        if (settingsPanel && typeof MO === 'function') {
          if (!settingsObserver) {
            settingsObserver = new MO(records => {
              if (mutationsAffectPanels(records)) scheduleSyncPanels()
            })
          }
          try {
            settingsObserver.observe(settingsPanel, {
              childList: true,
              subtree: true,
            })
          } catch {}
        }
      }
      const rightbarPanel = doc?.querySelector?.('[data-sidebar-right-panel]') ?? null
      if (rightbarPanel !== observedRightbar) {
        rightbarObserver?.disconnect?.()
        if (observedRightbar && onRightbarTransitionEnd && typeof observedRightbar.removeEventListener === 'function') {
          observedRightbar.removeEventListener('transitionend', onRightbarTransitionEnd)
        }
        observedRightbar = rightbarPanel
        if (rightbarPanel) {
          if (typeof MO === 'function') {
            if (!rightbarObserver) {
              rightbarObserver = new MO(records => {
                for (const rec of records) {
                  if (rec?.type === 'attributes') {
                    scheduleSyncPanels()
                    return
                  }
                }
                if (mutationsAffectPanels(records)) scheduleSyncPanels()
              })
            }
            try {
              rightbarObserver.observe(rightbarPanel, {
                attributes: true,
                attributeFilter: ['data-sidebar-right-open', 'data-sidebar-right-panel', 'style'],
                childList: true,
                subtree: true,
              })
            } catch {}
          }
          if (typeof rightbarPanel.addEventListener === 'function') {
            if (!onRightbarTransitionEnd) {
              onRightbarTransitionEnd = ev => {
                if (!ev || !ev.propertyName || ev.propertyName === 'transform') scheduleSyncPanels()
              }
            }
            rightbarPanel.addEventListener('transitionend', onRightbarTransitionEnd, { passive: true })
          }
        }
      }
    }

    function syncPanels() {
      if (disposed || !root) return 0
      observeAsideContainer()
      const panels = queryDynamicPanels(doc)
      if (resizeObserver) {
        const nextSet = new Set([root, ...panels])
        for (const node of observedNodes) {
          if (!nextSet.has(node)) {
            try { resizeObserver.unobserve(node) } catch {}
          }
        }
        for (const node of nextSet) {
          if (!observedNodes.has(node)) {
            try { resizeObserver.observe(node) } catch {}
          }
        }
        observedNodes = nextSet
      }
      return syncDynamicPanelOffsets(root, panels, rectCache, body)
    }

    function scheduleSyncPanels() {
      if (disposed || !root) return
      const raf = win?.requestAnimationFrame ?? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
      if (typeof raf !== 'function') {
        syncPanels()
        return
      }
      if (syncRafId) return
      let fired = false
      const id = raf(() => {
        fired = true
        syncRafId = 0
        syncPanels()
      })
      if (!fired) syncRafId = id
    }

    async function captureFromSource(source, { posterUrl = null, retryPoster = false } = {}) {
      if (disposed || !root) return { ok: false, reason: 'disposed' }
      const myGen = ++generation
      const rect = typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null
      const width = rect?.width > 0 ? rect.width : (win?.innerWidth || 1280)
      const height = rect?.height > 0 ? rect.height : (win?.innerHeight || 800)
      const result = await capturePreblurredSnapshot({
        source,
        width,
        height,
        doc,
        urlApi,
        createCanvas,
      })
      if (disposed || myGen !== generation) {
        if (result.ok && result.objectUrl) {
          try { urlApi?.revokeObjectURL?.(result.objectUrl) } catch {}
        }
        return { ok: false, reason: 'stale' }
      }
      if (result.ok && result.objectUrl) {
        revokeCurrent()
        currentObjectUrl = result.objectUrl
        applyBodyMode('snapshot', { objectUrl: result.objectUrl, zoneLuma: result.zoneLuma ?? null })
        syncPanels()
        return result
      }
      if (retryPoster && posterUrl) {
        return captureFromPosterUrl(posterUrl)
      }
      revokeCurrent()
      applyBodyMode('fallback', { posterUrl })
      syncPanels()
      return result
    }

    function captureFromPosterUrl(posterUrl) {
      if (disposed || !root) return Promise.resolve({ ok: false, reason: 'disposed' })
      if (!posterUrl || typeof ImageCtor !== 'function') {
        generation += 1
        revokeCurrent()
        applyBodyMode('fallback', { posterUrl })
        syncPanels()
        return Promise.resolve({ ok: false, reason: 'no-poster' })
      }
      const myGen = ++generation
      return new Promise(resolve => {
        let settled = false
        const img = new ImageCtor()
        try {
          const base = win?.location?.href
          if (base && new URL(posterUrl, base).origin !== new URL(base).origin) {
            img.crossOrigin = 'anonymous'
          }
        } catch {}
        img.decoding = 'async'
        const finishLoad = () => {
          if (settled) return
          settled = true
          if (disposed || myGen !== generation) {
            resolve({ ok: false, reason: 'stale' })
            return
          }
          void captureFromSource(img, { posterUrl, retryPoster: false }).then(resolve)
        }
        img.onload = finishLoad
        img.onerror = () => {
          if (settled) return
          settled = true
          if (disposed || myGen !== generation) {
            resolve({ ok: false, reason: 'stale' })
            return
          }
          revokeCurrent()
          applyBodyMode('fallback', { posterUrl })
          syncPanels()
          resolve({ ok: false, reason: 'poster-load-error' })
        }
        img.src = posterUrl
        if (img.complete && Number(img.naturalWidth) > 0) finishLoad()
      })
    }

    function capture({ video = null, posterUrl = null } = {}) {
      if (disposed || !root) return Promise.resolve({ ok: false, reason: 'disposed' })
      const resolvedPoster = posterUrl ?? extractSceneImageUrl(root, win)
      const videoReady = video && Number(video.readyState) >= 2 && Number(video.videoWidth) > 0 && Number(video.videoHeight) > 0
      if (videoReady) {
        return captureFromSource(video, { posterUrl: resolvedPoster, retryPoster: Boolean(resolvedPoster) })
      }
      return captureFromPosterUrl(resolvedPoster)
    }

    function installObservers(getCaptureInput) {
      if (disposed || !root) return
      const RO = win?.ResizeObserver ?? (typeof ResizeObserver === 'function' ? ResizeObserver : null)
      if (typeof RO === 'function' && !resizeObserver) {
        resizeObserver = new RO(() => {
          scheduleSyncPanels()
        })
      }
      const MO = win?.MutationObserver ?? (typeof MutationObserver === 'function' ? MutationObserver : null)
      // Track transient Portals (menus, modals, popovers, drawers) mounted as direct children of body
      // AND body[data-ds-dark-theme] toggles (to re-sync adaptive --kode-glass-boost-* without re-capturing).
      // Direct childList ONLY (subtree: false) so chat message streaming never wakes this observer.
      if (typeof MO === 'function' && !portalObserver && body) {
        portalObserver = new MO(records => {
          let themeChanged = false
          for (const rec of records) {
            if (rec?.type === 'attributes' && rec.attributeName === 'data-ds-dark-theme') {
              themeChanged = true
              break
            }
          }
          if (themeChanged && !disposed && currentMode === 'snapshot') {
            const entry = activeBodyOwners.get(ownerToken)
            if (entry && latestActiveOwnerForBody(body) === entry) {
              writeBodyBoosts(body, entry.zoneLuma ?? null)
            }
          }
          if (mutationsAffectPanels(records)) scheduleSyncPanels()
        })
        try {
          portalObserver.observe(body, {
            childList: true,
            attributes: true,
            attributeFilter: ['data-ds-dark-theme'],
          })
        } catch {}
      }
      if (typeof MO === 'function' && !mutationObserver) {
        mutationObserver = new MO(() => {
          scheduleSyncPanels()
        })
        const frame = doc?.querySelector?.('[data-slot="root"] > [class$="_frame"]')
        if (frame) {
          mutationObserver.observe(frame, {
            attributes: true,
            attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer', 'data-rightbar-collapsed', 'data-rightbar-fullscreen', 'style'],
          })
        }
        // Watch only structural chrome containers (never chat message flow) so streaming never triggers panel sync.
        const phase = root.closest?.('[data-phase]') ?? null
        if (phase) {
          mutationObserver.observe(phase, { childList: true })
          const header = phase.querySelector?.('header[data-window-drag]') ?? null
          if (header) mutationObserver.observe(header, { childList: true })
        }
        const scroller = root.querySelector?.('[data-conversation-scroll]') ?? null
        if (scroller) mutationObserver.observe(scroller, { childList: true })
        observeAsideContainer()
      }
      if (win && typeof win.addEventListener === 'function' && !onWindowResize) {
        const setT = win.setTimeout?.bind(win) ?? setTimeout
        const clearT = win.clearTimeout?.bind(win) ?? clearTimeout
        onWindowResize = () => {
          scheduleSyncPanels()
          if (resizeTimer) clearT(resizeTimer)
          resizeTimer = setT(() => {
            resizeTimer = 0
            if (disposed) return
            const input = typeof getCaptureInput === 'function' ? getCaptureInput() : null
            if (input) void capture(input)
          }, resizeDebounceMs)
        }
        win.addEventListener('resize', onWindowResize, { passive: true })
      }
      syncPanels()
    }

    function dispose() {
      if (disposed) return
      disposed = true
      generation += 1
      if (syncRafId) {
        const cancelRaf = win?.cancelAnimationFrame ?? (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)
        cancelRaf?.(syncRafId)
        syncRafId = 0
      }
      if (resizeTimer) {
        const clearT = win?.clearTimeout?.bind(win) ?? clearTimeout
        clearT(resizeTimer)
        resizeTimer = 0
      }
      resizeObserver?.disconnect?.()
      resizeObserver = null
      observedNodes.clear()
      mutationObserver?.disconnect?.()
      mutationObserver = null
      asideObserver?.disconnect?.()
      asideObserver = null
      observedAside = null
      portalObserver?.disconnect?.()
      portalObserver = null
      seatObserver?.disconnect?.()
      seatObserver = null
      observedSeat = null
      toolsObserver?.disconnect?.()
      toolsObserver = null
      observedTools = null
      settingsObserver?.disconnect?.()
      settingsObserver = null
      observedSettings = null
      rightbarObserver?.disconnect?.()
      rightbarObserver = null
      if (observedRightbar && onRightbarTransitionEnd && typeof observedRightbar.removeEventListener === 'function') {
        observedRightbar.removeEventListener('transitionend', onRightbarTransitionEnd)
      }
      observedRightbar = null
      onRightbarTransitionEnd = null
      if (onWindowResize && win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('resize', onWindowResize)
      }
      onWindowResize = null
      revokeCurrent()
      root?.removeAttribute?.('data-kode-scene-glass')
      const hadOwner = activeBodyOwners.delete(ownerToken)
      if (hadOwner) {
        const remaining = latestActiveOwnerForBody(body)
        if (remaining) {
          writeBodyGlass(body, remaining.mode, remaining)
        } else {
          writeBodyGlass(body, 'idle')
        }
      }
      if (!_internal && body) {
        const set = explicitControllersByBody.get(body)
        if (set) {
          set.delete(ownerToken)
          if (set.size === 0) {
            explicitControllersByBody.delete(body)
            notifyStaticWatchers(body)
          }
        }
      }
    }

    return {
      capture,
      captureFromSource,
      captureFromPosterUrl,
      syncPanels,
      scheduleSyncPanels,
      installObservers,
      dispose,
      getObjectUrl: () => currentObjectUrl,
      getMode: () => currentMode,
    }
  }

  // Unified static-wallpaper watcher: automatically generates the exact same blur(10px) saturate(115%)
  // pre-blurred poster for static image wallpapers (and still-mode video-only wallpapers) without
  // requiring [data-kode-scene-motion] or editing session-appearance.js / pa-cockpit.js.
  // Yields immediately whenever an explicit controller (e.g. motion video mode) is active on body.
  function installStaticSceneWatcher({
    doc = env.document ?? (typeof document !== 'undefined' ? document : null),
    win = doc?.defaultView ?? env.window ?? (typeof window !== 'undefined' ? window : null),
    urlApi = env.URL ?? win?.URL ?? (typeof URL !== 'undefined' ? URL : null),
    createCanvas = env.createCanvas,
    ImageCtor = env.Image ?? win?.Image ?? (typeof Image !== 'undefined' ? Image : null),
    resizeDebounceMs = DEFAULT_RESIZE_DEBOUNCE_MS,
  } = {}) {
    const body = doc?.body ?? null
    if (!doc || !body) {
      return { refresh: () => {}, dispose: () => {}, getController: () => null }
    }
    let disposed = false
    let activeRoot = null
    let activeCtrl = null
    let lastCaptureSig = ''
    let attrObserver = null
    let rootStyleObserver = null
    let structObserver = null
    let videoCleanup = null
    let refreshScheduled = false

    function clearVideoListener() {
      if (videoCleanup) {
        try { videoCleanup() } catch {}
        videoCleanup = null
      }
    }

    function teardownActive() {
      clearVideoListener()
      rootStyleObserver?.disconnect?.()
      rootStyleObserver = null
      if (activeCtrl) {
        activeCtrl.dispose()
        activeCtrl = null
      }
      activeRoot = null
      lastCaptureSig = ''
    }

    function findStaticSceneRoot() {
      if (!doc || typeof doc.querySelectorAll !== 'function') return null
      try {
        const list = doc.querySelectorAll(STATIC_SCENE_SELECTOR)
        let firstFallback = null
        for (const el of list) {
          if (!el || el.hasAttribute?.('data-kode-scene-motion')) continue
          if (!firstFallback) firstFallback = el
          if (typeof el.getBoundingClientRect === 'function') {
            const r = el.getBoundingClientRect()
            if (r && r.width > 0 && r.height > 0) return el
          } else {
            return el
          }
        }
        return firstFallback
      } catch {}
      return null
    }

    function readStaticInput(sceneRoot) {
      const posterUrl = extractSceneImageUrl(sceneRoot, win)
      const videoEl = sceneRoot?.querySelector?.('.kode-scene-video[data-scene-mode="still"] video, .kode-pa-scene-video video') ?? null
      return { video: posterUrl ? null : videoEl, posterUrl }
    }

    function refresh() {
      refreshScheduled = false
      if (disposed) return
      if (hasExplicitController(body)) {
        teardownActive()
        return
      }
      const sceneRoot = findStaticSceneRoot()
      if (!sceneRoot) {
        teardownActive()
        return
      }
      const MO = win?.MutationObserver ?? (typeof MutationObserver === 'function' ? MutationObserver : null)
      if (sceneRoot !== activeRoot) {
        teardownActive()
        activeRoot = sceneRoot
        activeCtrl = createController({
          root: sceneRoot,
          doc,
          win,
          urlApi,
          createCanvas,
          ImageCtor,
          resizeDebounceMs,
          _internal: true,
        })
        activeCtrl.installObservers(() => readStaticInput(activeRoot))
        if (typeof MO === 'function') {
          rootStyleObserver = new MO(() => scheduleRefresh())
          try {
            rootStyleObserver.observe(sceneRoot, {
              attributes: true,
              attributeFilter: ['style', 'data-kode-scene', 'data-kode-scene-motion'],
            })
          } catch {}
        }
      }
      const { video, posterUrl } = readStaticInput(sceneRoot)
      const videoSrc = video?.currentSrc || video?.getAttribute?.('src') || ''
      const videoReady = Boolean(video && Number(video.readyState) >= 2 && Number(video.videoWidth) > 0 && Number(video.videoHeight) > 0)
      const sig = `${posterUrl || ''}|${videoSrc}|${videoReady ? '1' : '0'}`
      if (!posterUrl && video && !videoReady && typeof video.addEventListener === 'function') {
        clearVideoListener()
        const onLoaded = () => {
          clearVideoListener()
          scheduleRefresh()
        }
        video.addEventListener('loadeddata', onLoaded, { once: true })
        videoCleanup = () => video.removeEventListener('loadeddata', onLoaded)
      }
      if (sig === lastCaptureSig) {
        activeCtrl?.syncPanels?.()
        return
      }
      lastCaptureSig = sig
      void activeCtrl?.capture?.({ video, posterUrl })
    }

    function scheduleRefresh() {
      if (disposed || refreshScheduled) return
      refreshScheduled = true
      Promise.resolve().then(() => {
        if (!disposed) refresh()
      })
    }

    const MO = win?.MutationObserver ?? (typeof MutationObserver === 'function' ? MutationObserver : null)
    if (typeof MO === 'function') {
      // Attribute-only subtree observer on data-kode-scene / data-kode-scene-motion: 0 fires during chat streaming/typing.
      attrObserver = new MO(() => scheduleRefresh())
      try {
        attrObserver.observe(body, {
          attributes: true,
          attributeFilter: ['data-kode-scene', 'data-kode-scene-motion'],
          subtree: true,
        })
      } catch {}

      // Structural mount/unmount watcher for JSX-mounted static scenes (e.g. .kode-pa-chat-panel[data-kode-scene]) skipping chat flow & editors.
      const mountTarget = doc.querySelector?.('[data-slot="root"]') ?? body
      structObserver = new MO(records => {
        for (const rec of records) {
          const t = rec?.target
          if (t && typeof t.closest === 'function') {
            try {
              if (t.closest('[contenteditable="true"], [data-chat-flow]')) continue
            } catch {}
          }
          const checkNodes = list => {
            if (!list) return false
            for (const n of list) {
              if (!n || n.nodeType !== 1) continue
              try {
                if (n.matches?.(ANY_SCENE_SELECTOR) || n.querySelector?.(ANY_SCENE_SELECTOR)) return true
              } catch {}
            }
            return false
          }
          if (checkNodes(rec.addedNodes) || checkNodes(rec.removedNodes)) {
            scheduleRefresh()
            return
          }
        }
      })
      try {
        structObserver.observe(mountTarget, { childList: true, subtree: mountTarget !== body })
      } catch {}
    }

    let bodySet = staticWatcherCallbacksByBody.get(body)
    if (!bodySet) {
      bodySet = new Set()
      staticWatcherCallbacksByBody.set(body, bodySet)
    }
    const watcherEntry = { immediate: refresh, deferred: scheduleRefresh }
    bodySet.add(watcherEntry)

    refresh()

    return {
      refresh,
      getController: () => activeCtrl,
      dispose() {
        if (disposed) return
        disposed = true
        teardownActive()
        attrObserver?.disconnect?.()
        attrObserver = null
        structObserver?.disconnect?.()
        structObserver = null
        const set = staticWatcherCallbacksByBody.get(body)
        if (set) {
          set.delete(watcherEntry)
          if (set.size === 0) staticWatcherCallbacksByBody.delete(body)
        }
      },
    }
  }

  // In default browser runtime (no custom mock document/window passed), automatically bootstrap static-scene
  // poster generation on the next microtask unless the caller synchronously creates an explicit controller.
  let autoStaticWatcher = null
  const shouldAutoWatch = env.autoWatchStaticScene !== false
    && !env.document
    && !env.window
    && typeof document !== 'undefined'
    && typeof window !== 'undefined'
  if (shouldAutoWatch) {
    Promise.resolve().then(() => {
      const body = document?.body
      if (!body || hasExplicitController(body)) return
      autoStaticWatcher = installStaticSceneWatcher({ doc: document, win: window })
    })
  }

  return {
    DEFAULT_BLUR_PX,
    DEFAULT_SATURATE_PCT,
    BOOST_DARK_THRESHOLD,
    BOOST_LIGHT_THRESHOLD,
    BOOST_MAX,
    DYNAMIC_PANEL_SELECTORS,
    DYNAMIC_PANEL_UNION_SELECTOR,
    extractSceneImageUrl,
    computeCoverCrop,
    computeSnapshotSize,
    computePanelOffsetVars,
    sampleCanvasZoneLuma,
    computeGlassBoosts,
    capturePreblurredSnapshot,
    queryDynamicPanels,
    syncDynamicPanelOffsets,
    createController,
    installStaticSceneWatcher,
    disposeAutoWatcher: () => {
      autoStaticWatcher?.dispose?.()
      autoStaticWatcher = null
    },
  }
}
