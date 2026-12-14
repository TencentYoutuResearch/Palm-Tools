// Kode extension view bridge (kode.extension/v1). Host-authored; Kode injects
// it into every extension view before the page's own scripts run.
//
// What a view gets:
//   <html data-kode-embed="1" data-kode-platform="macos|windows|linux">
//     plus the `htmlAttributes` its manifest declares for this platform;
//   CSS --kode-traffic-lights-inset: room the macOS window buttons need at
//     the top-left, because the view covers Kode's titlebar;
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
  let layer = null
  const ensureLayer = () => {
    if (layer?.isConnected) return layer
    const host = document.createElement('kode-host-layer')
    host.style.cssText = 'position:fixed;inset:auto 16px 16px auto;z-index:2147483647;pointer-events:none'
    const shadow = host.attachShadow({ mode: 'closed' })
    shadow.innerHTML = `<style>
      :host { all: initial; }
      .stack { display: flex; flex-direction: column; gap: 8px; align-items: flex-end; font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      .toast { pointer-events: auto; max-width: 360px; padding: 10px 12px; border-radius: 10px; border: 1px solid; box-shadow: 0 8px 24px rgba(0,0,0,.14); cursor: default; animation: in .16s ease-out; }
      .toast.light { background: #fff; color: #1f2328; border-color: rgba(31,35,40,.12); }
      .toast.dark { background: #26272b; color: #ececed; border-color: rgba(255,255,255,.12); }
      .toast .title { font-weight: 600; }
      .toast .detail { margin-top: 2px; opacity: .78; white-space: pre-wrap; word-break: break-word; }
      .toast.error { border-left: 3px solid #d1453b; }
      .toast.warning { border-left: 3px solid #c98a12; }
      @keyframes in { from { opacity: 0; transform: translateY(6px); } }
    </style><div class="stack"></div>`
    root.appendChild(host)
    layer = shadow.querySelector('.stack')
    return layer
  }
  const showToast = ({ title = '', detail = '', severity = 'info', theme = 'light', durationMs = 4000 }) => {
    const item = document.createElement('div')
    item.className = `toast ${theme === 'dark' ? 'dark' : 'light'} ${severity}`
    const head = document.createElement('div')
    head.className = 'title'
    head.textContent = title
    item.append(head)
    if (detail) {
      const body = document.createElement('div')
      body.className = 'detail'
      body.textContent = detail
      item.append(body)
    }
    item.addEventListener('click', () => item.remove())
    ensureLayer().append(item)
    setTimeout(() => item.remove(), Math.max(1500, durationMs))
  }
  Object.defineProperty(window, '__kodeHostReceive', {
    value: message => {
      if (message?.type === 'toast') showToast(message)
      // Kode's own appearance, which can differ from the system's.
      if (message?.type === 'theme' && (message.theme === 'dark' || message.theme === 'light')) {
        root.setAttribute('data-kode-theme', message.theme)
        root.style.colorScheme = message.theme
      }
      window.dispatchEvent(new CustomEvent('kode-host', { detail: message }))
    },
  })

  // Window dragging: the view covers Kode's titlebar.
  if (config.drag && nativeHost) {
    const style = document.createElement("style"); style.textContent = `${config.drag.selector} { -webkit-app-region: drag; } ${config.drag.exclude ?? "[data-window-drag-controls]"},
      [data-window-drag-controls], [data-window-drag-exclude], [data-window-drag-recall],
      button, a, input, textarea, select, summary, [contenteditable]:not([contenteditable="false"]),
      [role="button"], [role="tab"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"],
      [role="menuitemradio"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"],
      [role="slider"], [role="combobox"], [role="textbox"], [role="dialog"], [role="alertdialog"],
      [role="menu"], [role="listbox"], [role="tooltip"] { -webkit-app-region: no-drag; }`; root.appendChild(style)
  }
  if (config.drag && !nativeHost) {
    const interactive = 'button,a,input,textarea,select,summary,[role=button],[role=tab],[contenteditable]'
    const skip = config.drag.exclude ? `${interactive},${config.drag.exclude}` : interactive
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
})()
