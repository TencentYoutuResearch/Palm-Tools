// Kode extension view bridge (kode.extension/v1). Host-authored; Kode injects
// it into every extension view before the page's own scripts run.
//
// What a view gets:
//   <html data-kode-embed="1" data-kode-platform="macos|windows|linux">
//     plus the `htmlAttributes` its manifest declares for this platform;
//   CSS --kode-traffic-lights-inset: room the macOS window buttons need at
//     the top-left, because the view covers Kode's titlebar;
//   window dragging over the manifest's `dragRegion.selector` elements: the
//     window drags everywhere inside them except on their controls, and a
//     control elsewhere in the page never blocks dragging. `dragRegion.exclude`
//     names surfaces that opt out by their whole box, wherever they are;
//   window.kodeHost.request(action, params): ask Kode to do something.
//     Session views: "switch-view" {to: "tui", session}, "open-session"
//     {session, tab}, "leave", and for hosting Kode's panels "panels" (Kode
//     answers with a "kode-panels" message), "panel-show" {extension,
//     panel, rect} and "panel-hide" {extension, panel}.
//     DSH settings: "interface-preferences-changed" {tokenIsland: boolean,
//     tokenPeriod: "today" | "month" | "all" | "follow"}.
//     Panels: "badge" {count}, "notify" {title, body, severity},
//     "open-session" {session_uuid}, "close";
//   <html data-kode-theme="dark|light"> following Kode's appearance (sent
//     as a "theme" message, also delivered as an event);
//   window "kode-host" CustomEvent: messages from Kode. Kode draws its own
//     notifications on top of the view, so views need not handle "toast".
(() => {
  if (window.top !== window || window.__kodeHostReceive) return
  const nativeHost = window.kodeHost
  const config = __KODE_EMBED_CONFIG__
  const root = document.documentElement
  root.setAttribute('data-kode-embed', '1')
  root.setAttribute('data-kode-platform', config.platform)
  for (const [name, value] of Object.entries(config.attributes)) root.setAttribute(name, value)
  if (config.platform === 'macos') root.style.setProperty('--kode-traffic-lights-inset', '78px')

  // View → host. A hidden frame navigation is intercepted by Kode and never
  // loads; the page itself does not navigate.
  const request = nativeHost ? (action, params) => nativeHost.request(action, params).catch(console.warn) : (action, params) => {
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.src = `kode-host://${encodeURIComponent(action)}?params=${encodeURIComponent(JSON.stringify(params ?? {}))}`
    root.appendChild(frame)
    setTimeout(() => frame.remove(), 2000)
  }
  if (!nativeHost) Object.defineProperty(window, 'kodeHost', { value: Object.freeze({ version: 1, request }) })

  // macOS: Cmd+W hides the main window without quitting Kode, matching the
  // main webview and red close button even if the key reaches the child page.
  if (config.platform === 'macos') {
    window.addEventListener('keydown', event => {
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
          (event.code === 'KeyW' || event.key === 'w' || event.key === 'W')) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!nativeHost && document.querySelector('form#token-form input[name="token"]')) {
          window.location.assign('kode-host://hide-window')
        } else {
          request('hide-window')
        }
      }
    }, true)
  }

  // Diagnostic bridge: capture uncaught errors / auth stalls / blank pages
  // inside the child webview into Kode's unified app log (capped per page load).
  let diagCount = 0
  const reportDiag = (level, event, message) => {
    if (diagCount >= 12) return
    diagCount += 1
    request('view-diag', {
      level,
      event,
      message: String(message ?? '').slice(0, 4000),
    })
  }
  window.addEventListener('error', event => {
    const loc = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : ''
    reportDiag('error', 'js-error', event.error?.stack || `${event.message || 'Script error'}${loc}`)
  })
  window.addEventListener('unhandledrejection', event => {
    const reason = event.reason instanceof Error ? (event.reason.stack || event.reason.message) : String(event.reason ?? 'unhandled rejection')
    reportDiag('error', 'unhandledrejection', reason)
  })

  // Sanitized wallpaper timing bridge (video-src-set → loadeddata → playing).
  // Electron's extension-preload exposes kodeDesktop.reportWallpaperTiming
  // before page scripts run; attach a matching bounded forwarder when an
  // embed host supplies an extensible kodeDesktop without one yet.
  const WALLPAPER_TIMING_STAGES = new Set([
    'session-opened',
    'avatar-library-ready',
    'video-src-set',
    'loadeddata',
    'canplay',
    'playing',
    'video-error',
  ])
  const WALLPAPER_TIMING_WINDOW_MS = 10000
  const WALLPAPER_TIMING_MAX_PER_WINDOW = 64
  let wallpaperTimingWindowStart = 0
  let wallpaperTimingCount = 0
  const reportWallpaperTiming = entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const stage = typeof entry.stage === 'string' ? entry.stage.trim() : ''
    if (!WALLPAPER_TIMING_STAGES.has(stage)) return false
    const now = Date.now()
    if (now - wallpaperTimingWindowStart >= WALLPAPER_TIMING_WINDOW_MS || now < wallpaperTimingWindowStart) {
      wallpaperTimingWindowStart = now
      wallpaperTimingCount = 0
    }
    if (wallpaperTimingCount >= WALLPAPER_TIMING_MAX_PER_WINDOW) return false
    wallpaperTimingCount += 1
    const payload = { level: 'info', event: 'wallpaper-timing', stage }
    for (const key of ['navId', 'elapsedMs', 'rendererElapsedMs', 'pageMs', 'readyState']) {
      if (typeof entry[key] === 'number' && Number.isFinite(entry[key])) payload[key] = entry[key]
    }
    for (const key of ['hintUsed', 'cacheLikely', 'partnerMain', 'pooledHit']) {
      if (typeof entry[key] === 'boolean') payload[key] = entry[key]
    }
    for (const key of ['hostKind', 'mode', 'errorKind']) {
      if (typeof entry[key] === 'string') payload[key] = entry[key].slice(0, 32)
    }
    request('view-diag', payload)
    return true
  }
  if (config.localDsh && window.kodeDesktop && typeof window.kodeDesktop === 'object' &&
      typeof window.kodeDesktop.reportWallpaperTiming !== 'function' &&
      Object.isExtensible(window.kodeDesktop)) {
    Object.defineProperty(window.kodeDesktop, 'reportWallpaperTiming', {
      value: reportWallpaperTiming,
      configurable: false,
      enumerable: true,
      writable: false,
    })
    if (Array.isArray(window.__kodeWallpaperTiming)) {
      for (const buffered of window.__kodeWallpaperTiming.slice(-WALLPAPER_TIMING_MAX_PER_WINDOW)) {
        reportWallpaperTiming(buffered)
      }
    }
  }

  // DSH can insert its stylesheet bundle after the document load event.
  function checkLocalStylesheets() {
    let reported = false, timer
    const check = () => {
      if (reported) return
      for (const link of document.querySelectorAll('link[rel~="stylesheet"][href]')) {
        if (link.disabled || link.relList.contains('alternate') || (link.media && !matchMedia(link.media).matches)) continue
        const url = new URL(link.href, location.href)
        if (url.origin !== location.origin) continue
        try { if (link.sheet && link.sheet.cssRules.length > 0) continue } catch { continue }
        reported = true
        observer.disconnect()
        // Report only the path: asset URLs may carry credentials in their query.
        request('view-diag', { level: 'warn', event: 'stylesheet-load-failed', message: url.pathname.slice(0, 500) })
        break
      }
    }
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(check, 2000)
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.head, { childList: true, subtree: true })
    window.addEventListener('pagehide', () => { observer.disconnect(); clearTimeout(timer) }, { once: true })
    schedule()
  }

  const initializeLocalDsh = () => {
    const form = document.querySelector('form#token-form input[name="token"]')?.form
    if (!form) {
      setTimeout(() => {
        const textLen = document.body?.innerText?.trim().length ?? 0
        if (textLen === 0) reportDiag('warn', 'blank-page', `dsh page body is still empty 2s after DOMContentLoaded (readyState=${document.readyState})`)
      }, 2000)
      return
    }
    // The sign-in page blocks child frames. Kode intercepts top-level actions
    // in the same navigation handler and cancels them before the page changes.
    const loginAction = action => nativeHost ? request(action) : window.location.assign(`kode-host://${action}`)
    const controls = document.createElement('p')
    for (const [text, action] of [['重新连接本机 Kode', 'reconnect-local-dsh'], ['返回 Kode', 'leave']]) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = text
      button.onclick = () => loginAction(action)
      controls.append(button)
    }
    form.before(controls)
    const key = 'kode.local-dsh.last-reconnect'
    if (Date.now() - Number(sessionStorage.getItem(key)) > 30000) {
      sessionStorage.setItem(key, String(Date.now()))
      loginAction('reconnect-local-dsh')
    } else {
      if (!nativeHost) window.location.assign(`kode-host://view-diag?params=${encodeURIComponent(JSON.stringify({ level: 'warn', event: 'token-form-cooldown', message: 'dsh landed on token sign-in page again within 30s cooldown' }))}`)
    }
  }
  if (config.localDsh) {
    if (document.readyState === 'complete') checkLocalStylesheets()
    else window.addEventListener('load', checkLocalStylesheets, { once: true })
    if (document.readyState === 'loading' || !nativeHost) window.addEventListener('DOMContentLoaded', initializeLocalDsh, { once: true })
    else initializeLocalDsh()
  }

  // Host → view.
  const MAX_TOASTS = 3
  const SAFE_AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i
  const VALID_SEVERITIES = new Set(['info', 'success', 'warning', 'error'])
  const VALID_STATUSES = new Set(['running', 'done', 'awaiting', 'failed', 'system'])
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

  let layer = null
  let anonToastSeq = 0
  const activeToasts = new Map()

  const isSafeAvatarDataUrl = value =>
    typeof value === 'string' && SAFE_AVATAR_DATA_URL_RE.test(value.trim())

  const collapseInlineText = value =>
    String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()

  const normalizeSeverity = severity =>
    VALID_SEVERITIES.has(severity) ? severity : 'info'

  const normalizeStatus = (status, severity) => {
    if (VALID_STATUSES.has(status)) return status
    if (severity === 'success') return 'done'
    if (severity === 'warning') return 'awaiting'
    if (severity === 'error') return 'failed'
    return 'system'
  }

  const firstGrapheme = text => {
    const clean = collapseInlineText(text)
    if (!clean) return ''
    if (graphemeSegmenter) {
      for (const { segment } of graphemeSegmenter.segment(clean)) {
        return segment.toUpperCase()
      }
    }
    return (Array.from(clean)[0] ?? '').toUpperCase()
  }

  const createSemanticIconSvg = (status, severity) => {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', '14')
    svg.setAttribute('height', '14')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '2')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    const addPath = d => {
      const path = document.createElementNS(SVG_NS, 'path')
      path.setAttribute('d', d)
      svg.append(path)
    }
    if (status === 'done' || severity === 'success') {
      addPath('M20 6 9 17l-5-5')
    } else if (status === 'awaiting' || severity === 'warning') {
      addPath('M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z')
      addPath('M12 9v4')
      addPath('M12 17h.01')
    } else if (status === 'failed' || severity === 'error') {
      addPath('M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z')
      addPath('m15 9-6 6')
      addPath('m9 9 6 6')
    } else if (status === 'running') {
      addPath('M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z')
      addPath('M12 16v-4')
      addPath('M12 8h.01')
    } else {
      addPath('m4 17 6-6-6-6')
      addPath('M12 19h8')
    }
    return svg
  }

  const ensureLayer = () => {
    if (layer?.isConnected) return layer
    const host = document.createElement('kode-host-layer')
    host.style.cssText = 'position:fixed;inset:auto 16px 16px auto;z-index:2147483647;pointer-events:none'
    const shadow = host.attachShadow({ mode: 'closed' })
    shadow.innerHTML = `<style>
      :host { all: initial; }
      *, *::before, *::after { box-sizing: border-box; }
      .stack {
        display: flex;
        flex-direction: column-reverse;
        gap: 8px;
        align-items: flex-end;
        max-width: calc(100vw - 32px);
        font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .toast {
        --accent: #8a95ab;
        --accent-tx: #a9b3c7;
        --accent-soft: rgba(138, 149, 171, 0.16);
        --bg: rgba(24, 29, 41, 0.92);
        --fg: #eef2f8;
        --fg-muted: #a0aac0;
        --fg-subtle: #8a95ab;
        --border: rgba(255, 255, 255, 0.14);
        --surface-avatar: #202737;
        --seam: #181d29;
        --hover: rgba(255, 255, 255, 0.08);
        --shadow: 0 8px 26px rgba(0, 0, 0, 0.44), 0 1px 4px rgba(0, 0, 0, 0.24);
        pointer-events: auto;
        width: min(320px, calc(100vw - 32px));
        max-width: 100%;
        padding: 9px 10px;
        border-radius: 20px;
        border: 1px solid color-mix(in srgb, var(--accent) 36%, var(--border));
        background: var(--bg);
        color: var(--fg);
        backdrop-filter: blur(18px) saturate(1.4);
        -webkit-backdrop-filter: blur(18px) saturate(1.4);
        box-shadow: var(--shadow);
        display: flex;
        align-items: center;
        gap: 10px;
        overflow: hidden;
        cursor: default;
        animation: in .18s cubic-bezier(.2, .9, .2, 1);
      }
      .toast.light {
        --accent: #64748b;
        --accent-tx: #475569;
        --accent-soft: rgba(100, 116, 139, 0.12);
        --bg: rgba(255, 255, 255, 0.94);
        --fg: #141926;
        --fg-muted: #4e5970;
        --fg-subtle: #64748b;
        --border: rgba(15, 23, 42, 0.12);
        --surface-avatar: #e7ecf5;
        --seam: #ffffff;
        --hover: rgba(15, 23, 42, 0.06);
        --shadow: 0 8px 24px rgba(15, 23, 42, 0.14), 0 1px 4px rgba(15, 23, 42, 0.06);
      }
      .toast[data-status="running"] { --accent: #5596ff; --accent-tx: #7cb0ff; --accent-soft: rgba(85, 150, 255, 0.16); }
      .toast[data-status="done"] { --accent: #4ed17e; --accent-tx: #5ee08e; --accent-soft: rgba(78, 209, 126, 0.15); }
      .toast[data-status="awaiting"] { --accent: #f7ad31; --accent-tx: #fbbf24; --accent-soft: rgba(247, 173, 49, 0.17); }
      .toast[data-status="failed"] { --accent: #ef4444; --accent-tx: #f87171; --accent-soft: rgba(239, 68, 68, 0.16); }
      .toast.light[data-status="running"] { --accent: #3b71e8; --accent-tx: #1d4ed8; --accent-soft: rgba(59, 113, 232, 0.12); }
      .toast.light[data-status="done"] { --accent: #16a34a; --accent-tx: #15803d; --accent-soft: rgba(22, 163, 74, 0.12); }
      .toast.light[data-status="awaiting"] { --accent: #d97706; --accent-tx: #b45309; --accent-soft: rgba(217, 119, 6, 0.13); }
      .toast.light[data-status="failed"] { --accent: #dc2626; --accent-tx: #b91c1c; --accent-soft: rgba(220, 38, 38, 0.12); }
      .avatar-wrap {
        position: relative;
        flex: none;
        width: 32px;
        height: 32px;
      }
      .avatar-face {
        width: 32px;
        height: 32px;
        border-radius: 50%;
        flex: none;
        overflow: hidden;
        display: grid;
        place-items: center;
        background: var(--surface-avatar);
        color: var(--accent-tx);
        box-shadow: inset 0 0 0 1px var(--border);
      }
      .avatar-face.is-fallback {
        background: var(--accent-soft);
        box-shadow: none;
      }
      .avatar-img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
      .avatar-badge {
        font-size: 13px;
        font-weight: 700;
        line-height: 1;
        letter-spacing: -0.02em;
        color: var(--accent-tx);
        user-select: none;
      }
      .status-dot {
        position: absolute;
        right: -1.5px;
        bottom: -1.5px;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        border: 2px solid var(--seam);
        background: var(--accent);
      }
      .status-dot[hidden] { display: none; }
      .body {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .title {
        min-width: 0;
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1.32;
        color: var(--fg);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .detail {
        min-width: 0;
        font-size: 11.5px;
        line-height: 1.35;
        color: var(--fg-muted);
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        text-overflow: ellipsis;
        overflow-wrap: anywhere;
      }
      .detail[hidden] { display: none; }
      .close {
        flex: none;
        width: 22px;
        height: 22px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--fg-subtle);
        font: 15px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        display: grid;
        place-items: center;
        cursor: pointer;
      }
      .close:hover { background: var(--hover); color: var(--fg); }
      .close:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      @keyframes in { from { opacity: 0; transform: translateY(6px); } }
      @media (prefers-reduced-motion: reduce) { .toast { animation: none; } }
    </style><div class="stack" role="region" aria-live="polite" aria-label="Notifications"></div>`
    root.appendChild(host)
    layer = shadow.querySelector('.stack')
    return layer
  }

  const removeToastByKey = key => {
    const entry = activeToasts.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    entry.el.remove()
    activeToasts.delete(key)
  }

  const renderAvatarFallback = (face, status, severity, sourceLabel) => {
    face.replaceChildren()
    face.classList.add('is-fallback')
    const initial = status !== 'system' ? firstGrapheme(sourceLabel) : ''
    if (initial) {
      const badge = document.createElement('span')
      badge.className = 'avatar-badge'
      badge.textContent = initial
      face.append(badge)
    } else {
      face.append(createSemanticIconSvg(status, severity))
    }
  }

  const renderAvatarContent = (entry, nextAvatarDataUrl) => {
    const safeUrl = isSafeAvatarDataUrl(nextAvatarDataUrl) ? nextAvatarDataUrl.trim() : null
    if (entry.renderedAvatarUrl === safeUrl && entry.avatarRendered) return
    entry.renderedAvatarUrl = safeUrl
    entry.avatarRendered = true
    if (safeUrl) {
      entry.avatarFace.replaceChildren()
      entry.avatarFace.classList.remove('is-fallback')
      const img = document.createElement('img')
      img.className = 'avatar-img'
      img.alt = ''
      img.draggable = false
      img.addEventListener('error', () => {
        if (entry.renderedAvatarUrl !== safeUrl) return
        entry.renderedAvatarUrl = null
        renderAvatarFallback(entry.avatarFace, entry.status, entry.severity, entry.sourceLabel)
      })
      img.src = safeUrl
      entry.avatarFace.append(img)
    } else {
      renderAvatarFallback(entry.avatarFace, entry.status, entry.severity, entry.sourceLabel)
    }
  }

  const showToast = (message = {}) => {
    const hasId = message.id !== undefined && message.id !== null && String(message.id) !== ''
    const key = hasId ? String(message.id) : `anon:${++anonToastSeq}`
    const severity = normalizeSeverity(message.severity)
    const status = normalizeStatus(message.status, severity)
    const theme = message.theme === 'dark' ? 'dark' : 'light'
    const title = collapseInlineText(message.title)
    const sourceLabel = collapseInlineText(message.sourceLabel)
    const rawDetail = collapseInlineText(message.detail)
    const detail = rawDetail || (status !== 'system' && sourceLabel && sourceLabel !== title ? sourceLabel : '')
    const durationMs = Math.max(1500, Number(message.durationMs) || 4000)

    const existing = activeToasts.get(key)
    if (existing) {
      existing.severity = severity
      existing.status = status
      existing.sourceLabel = sourceLabel
      existing.el.className = `toast ${theme} ${severity}`
      existing.el.setAttribute('data-status', status)
      existing.el.setAttribute('role', severity === 'error' ? 'alert' : 'status')
      existing.statusDot.hidden = status === 'system'
      if (title) existing.titleEl.textContent = title
      existing.detailEl.textContent = detail
      existing.detailEl.hidden = !detail
      // Update avatar in place without resetting timer or recreating the card.
      if (Object.prototype.hasOwnProperty.call(message, 'avatarDataUrl')) {
        renderAvatarContent(existing, message.avatarDataUrl)
      }
      return
    }

    const item = document.createElement('div')
    item.className = `toast ${theme} ${severity}`
    item.setAttribute('data-toast-id', key)
    item.setAttribute('data-status', status)
    item.setAttribute('role', severity === 'error' ? 'alert' : 'status')

    const avatarWrap = document.createElement('div')
    avatarWrap.className = 'avatar-wrap'
    avatarWrap.setAttribute('aria-hidden', 'true')

    const avatarFace = document.createElement('div')
    avatarFace.className = 'avatar-face'
    avatarWrap.append(avatarFace)

    const statusDot = document.createElement('span')
    statusDot.className = 'status-dot'
    statusDot.hidden = status === 'system'
    avatarWrap.append(statusDot)

    const body = document.createElement('div')
    body.className = 'body'

    const titleEl = document.createElement('div')
    titleEl.className = 'title'
    titleEl.textContent = title
    body.append(titleEl)

    const detailEl = document.createElement('div')
    detailEl.className = 'detail'
    detailEl.textContent = detail
    detailEl.hidden = !detail
    body.append(detailEl)

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'close'
    closeBtn.setAttribute('aria-label', 'Dismiss notification')
    closeBtn.textContent = '×'
    closeBtn.addEventListener('click', event => {
      event.stopPropagation()
      removeToastByKey(key)
    })

    item.append(avatarWrap, body, closeBtn)

    const entry = {
      key,
      el: item,
      avatarFace,
      statusDot,
      titleEl,
      detailEl,
      severity,
      status,
      sourceLabel,
      renderedAvatarUrl: null,
      avatarRendered: false,
      timer: setTimeout(() => removeToastByKey(key), durationMs),
    }

    renderAvatarContent(entry, message.avatarDataUrl)
    activeToasts.set(key, entry)
    ensureLayer().append(item)

    while (activeToasts.size > MAX_TOASTS) {
      const oldestKey = activeToasts.keys().next().value
      if (oldestKey === undefined) break
      removeToastByKey(oldestKey)
    }
  }

  Object.defineProperty(window, '__kodeHostReceive', {
    value: message => {
      if (message?.type === 'toast') showToast(message)
      if (message?.type === 'toast-dismiss' && message.id !== undefined && message.id !== null) {
        removeToastByKey(String(message.id))
      }
      // Kode's own appearance, which can differ from the system's.
      if (message?.type === 'theme' && (message.theme === 'dark' || message.theme === 'light')) {
        root.setAttribute('data-kode-theme', message.theme)
        root.style.colorScheme = message.theme
        for (const entry of activeToasts.values()) {
          entry.el.classList.toggle('dark', message.theme === 'dark')
          entry.el.classList.toggle('light', message.theme === 'light')
        }
      }
      window.dispatchEvent(new CustomEvent('kode-host', { detail: message }))
    },
  })

  // Window dragging: the view covers Kode's titlebar.
  // Electron hands the page's `-webkit-app-region` boxes to the native window, which
  // hit-tests them by geometry in DOM order and ignores stacking and overflow
  // clipping (dsh's `window-drag/regions.js` states the rule). A `no-drag` box
  // subtracts from the draggable area wherever it is, visible or not, so a control
  // scrolled underneath a drag row must not contribute one: controls are excluded
  // only inside a drag row, and a surface that is not a row's descendant opts out
  // with its own mark.
  const dragControls = 'button, a, input, textarea, select, summary, [contenteditable]:not([contenteditable="false"]), [draggable="true"], [role="button"], [role="tab"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="slider"], [role="combobox"], [role="textbox"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"]'
  if (config.drag && nativeHost) {
    const dragRow = `:where(${config.drag.selector}, [data-window-drag], [data-window-drag-controls])`
    const surfaces = [config.drag.exclude, '[data-window-drag-controls]', '[data-window-drag-exclude]', '[data-window-drag-recall]',
      'body > :not(#root)', 'body > [data-document-portal] > *'].filter(Boolean).join(', ')
    const style = document.createElement('style')
    style.textContent = [
      // Chromium inherits the property: reset it, so that only explicit owners contribute boxes.
      ':where(html[data-kode-platform="macos"] *) { -webkit-app-region: initial; }',
      `${config.drag.selector} { -webkit-app-region: drag; }`,
      `${surfaces} { -webkit-app-region: no-drag; }`,
      `${dragRow} :is(${dragControls}) { -webkit-app-region: no-drag; }`,
    ].join('\n')
    root.appendChild(style)
    if (config.platform === 'macos') watchDragRows()
  }
  if (config.drag && !nativeHost) {
    const skip = config.drag.exclude ? `${dragControls},${config.drag.exclude}` : dragControls
    const inRegion = target => target instanceof Element && target.closest(config.drag.selector) && !target.closest(skip)
    const invoke = command => window.__TAURI_INTERNALS__?.invoke(command).catch(() => {})
    document.addEventListener('mousedown', event => {
      if (event.button !== 0 || event.detail > 1 || !inRegion(event.target)) return
      event.preventDefault()
      invoke('plugin:window|start_dragging')
    }, true)
    document.addEventListener('dblclick', event => {
      if (inRegion(event.target)) invoke('plugin:window|internal_toggle_maximize')
    }, true)
  }

  // Electron rebuilds the window's drag rects only when a style pass changes a
  // computed app-region value (electron#32341), so a drag row that moves, resizes,
  // appears or leaves without one keeps its old rects. While a row's viewport box
  // keeps changing, mark <body> for one frame at a time: the mark is `no-drag`
  // itself, and the rows inside it still declare drag and win in document order, so
  // its only effect is that recalculation. A frame without a change clears it, and
  // the watch ends after a short grace period because a transition's first frame
  // still reports the box's from-value.
  function watchDragRows() {
    // A manifest may name an unusable selector; its style rule is ignored the same way.
    try { document.querySelector(config.drag.selector) } catch (error) { console.warn(error); return }
    const mark = 'data-window-drag-recall'
    const grace = 2
    const rows = () => Array.from(document.querySelectorAll(config.drag.selector))
    const box = row => {
      const { x, y, width, height } = row.getBoundingClientRect()
      return `${x},${y},${width},${height}`
    }
    const isRow = node => node instanceof Element && node.matches(config.drag.selector)
    const containsRow = node => node instanceof Element && node.querySelector(config.drag.selector) !== null
    const size = new ResizeObserver(arm)
    const watched = new Set()
    let signature, frame = 0, quiet = 0
    function measure() {
      frame = 0
      document.body.removeAttribute(mark)
      const live = rows()
      for (const row of watched) if (!live.includes(row)) { size.unobserve(row); watched.delete(row) }
      for (const row of live) if (!watched.has(row)) { size.observe(row); watched.add(row) }
      const next = live.map(box).join('|')
      const moved = next !== signature
      signature = next
      if (!moved && quiet === 0) return
      quiet = moved ? grace : quiet - 1
      if (moved) document.body.setAttribute(mark, '')
      schedule()
    }
    function arm() { quiet = grace; schedule() }
    function schedule() { if (!frame) frame = requestAnimationFrame(measure) }
    // A row moves with a child list change in a container that holds one, or with an
    // attribute or text change on it, inside it, or on an element holding one.
    new MutationObserver(records => {
      let live
      const touchesRow = record => {
        if (record.attributeName === mark) return false
        if ([...record.addedNodes, ...record.removedNodes].some(node => isRow(node) || containsRow(node))) return true
        const target = record.target instanceof Element ? record.target : record.target.parentElement
        if (!target) return false
        if (record.type === 'childList') return (live ??= rows()).some(row => target.contains(row))
        return target.closest(config.drag.selector) !== null || containsRow(target)
      }
      if (records.some(touchesRow)) arm()
    }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    // A row also slides with a transition or animation on it, inside it, or on an
    // element holding one.
    for (const type of ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel', 'animationstart', 'animationend'])
      document.addEventListener(type, event => {
        if (event.target instanceof Element && (event.target.closest(config.drag.selector) || containsRow(event.target))) arm()
      }, true)
    window.addEventListener('resize', arm)
    arm()
  }
})()
