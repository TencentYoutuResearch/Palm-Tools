import { guardSubframeNavigation, previewAllowed } from './web-policy.mjs'
import { BrowserWindow, powerMonitor, WebContentsView, app, session, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import {
  CONSOLE_ERROR_MAX_FRAMES,
  FIRST_INTERACTION_EVENTS,
  RENDERER_ERROR_EVENTS,
  WALLPAPER_DIAGNOSTIC_EVENT,
  allowConsoleErrorDiagnostic,
  allowWallpaperDiagnostic,
  createViewDiagnostics,
  diagnosticRoute,
  remoteScope,
  rendererError,
  resourceTimingDiagnostics,
  startupDiagnostics,
  viewTiming,
  wallpaperDiagnostics,
} from './view-diagnostics.mjs'
import { configureExtensionProxy, prepareExtensionAssets, recoverExtensionStyles } from './extension-session.mjs'
import { StableOrigin } from './dsh-origin.mjs'

export function extensionUrl(raw) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || url.username || url.password)
    throw new Error('Extension view requires a loopback origin')
  return url
}
export function viewBounds(rect, offset = { x: 0, y: 0 }) {
  if (![rect?.x, rect?.y, rect?.width, rect?.height].every(Number.isFinite)) throw new Error('Invalid view geometry')
  return { x: Math.round(rect.x + offset.x), y: Math.round(rect.y + offset.y), width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) }
}
export function viewEmbedConfig(extension, view, contribution, platform) {
  const localDsh = extension === 'kode.new-ui' && view === 'dsh'
  const attributes = { ...contribution?.html_attributes?.['*'], ...contribution?.html_attributes?.[platform] }
  // Windows Electron draws native caption buttons over the DSH web layout.
  // The marker makes DSH reserve its 32px caption row for dragging.
  if (platform === 'windows' && localDsh) attributes['data-windows-titlebar'] = ''
  return { platform, localDsh, drag: contribution?.drag_region ?? null, attributes }
}
const sameBounds = (a, b) => Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
const DEFAULT_WINDOW_TITLE = 'Kode'
const MAX_WINDOW_TITLE_LENGTH = 120
export function sanitizeWindowTitle(title) {
  if (typeof title !== 'string') return DEFAULT_WINDOW_TITLE
  const cleaned = title
    .replace(/[\u202a-\u202e\u2066-\u2069]+/g, '')
    .replace(/[\r\n\u2028\u2029\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return DEFAULT_WINDOW_TITLE
  const chars = Array.from(cleaned)
  return chars.length > MAX_WINDOW_TITLE_LENGTH
    ? `${chars.slice(0, MAX_WINDOW_TITLE_LENGTH - 1).join('').trimEnd()}…`
    : cleaned
}
const key = (extension, view) => JSON.stringify([extension, view])
const DEFAULT_HIDE_DEBOUNCE_MS = 32
// Views of this extension share one backend whose port changes on restart.
// They are served from a stable loopback origin so Web Storage survives.
const STABLE_ORIGIN_EXTENSION = 'kode.new-ui'
const captionColorReporter = `(() => {
  let last = ''
  const report = () => {
    const frame = document.querySelector('[class$="_frame"]')
    const color = frame ? getComputedStyle(frame, '::before').backgroundColor : ''
    if (!color || color === last) return
    last = color
    window.kodeHost?.request('caption-color', { color }).catch(() => {})
  }
  report()
  const observer = new MutationObserver(report)
  if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  setTimeout(report, 300)
  setTimeout(report, 1200)
  setInterval(report, 2000)
})()`

export class Views {
  constructor(window, engine, paths, desktop, browser, options = {}) {
    Object.assign(this, { window, engine, paths, desktop, browser })
    this.items = new Map()
    this.creating = new Map()
    this.generations = new Map()
    this.intents = new Map()
    this.hideTimers = new Map()
    this.seq = 0
    this.destroyed = false
    this.hideDebounceMs = Number.isFinite(options.hideDebounceMs) ? Math.max(0, options.hideDebounceMs) : DEFAULT_HIDE_DEBOUNCE_MS
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.log = options.log ?? createViewDiagnostics(join(app.getPath('userData'), 'view-diagnostics.jsonl'), () => ({
      version: app.getVersion(), bundle: this.bundleCommit, enginePid: this.engine.child?.pid,
    }))
    this.dshOrigin = options.dshOrigin !== undefined ? options.dshOrigin
      : new StableOrigin({ file: join(app.getPath('userData'), 'dsh-origin.json') })
  }
  /** The URL a view loads: DSH backends are reached through their stable origin. */
  async viewUrl(extension, backend) {
    if (extension !== STABLE_ORIGIN_EXTENSION || !this.dshOrigin) return new URL(backend.href)
    try { return extensionUrl((await this.dshOrigin.forward(backend.href)).href) }
    catch (error) {
      // Prefer a working view with per-port storage over no view at all.
      if (!this.destroyed) console.warn('DSH stable origin unavailable; loading the backend origin directly:', error.message)
      return new URL(backend.href)
    }
  }
  /** Reload a view after its backend restarted, possibly on another port. */
  reconnect(record) {
    clearTimeout(record.recoveryTimer)
    record.recoveryTimer = undefined
    return record.reconnecting ??= this.reloadBackend(record).finally(() => { record.reconnecting = undefined })
  }
  backendExited({ id, pid }) {
    if (id !== STABLE_ORIGIN_EXTENSION || !Number.isInteger(pid) || pid <= 0) return
    for (const record of this.items.values()) {
      if (record.extension === id && record.pid === pid) this.scheduleRecovery(record)
    }
  }
  scheduleRecovery(record) {
    if (this.destroyed || this.get(record.extension, record.name) !== record || record.recoveryTimer) return
    const now = this.now()
    record.attempts = (record.attempts ?? []).filter(at => now - at < 60000)
    const delay = [500, 2000, 8000][record.attempts.length]
    if (!delay) {
      this.log('backend-recovery-paused', record)
      return
    }
    record.attempts.push(now)
    record.recoveryTimer = setTimeout(() => {
      this.reconnect(record).catch(() => {
        this.log('backend-recovery-failed', record)
        this.scheduleRecovery(record)
      })
    }, delay)
  }
  async reloadBackend(record) {
    const resolved = await this.engine.invoke('extension_resolve_view', { extension: record.extension, view: record.name })
    if (this.destroyed || this.items.get(key(record.extension, record.name)) !== record) return
    const backend = extensionUrl(resolved.url)
    const url = record.direct ? backend : await this.viewUrl(record.extension, backend)
    if (this.destroyed || this.get(record.extension, record.name) !== record) return
    // Only a direct DSH view may follow a newly resolved loopback port.
    // A stable proxy must retain its original storage and IPC origin.
    if (url.origin !== record.origin && !(record.extension === STABLE_ORIGIN_EXTENSION &&
        record.direct && url.origin === backend.origin)) throw new Error('DSH origin changed; reopen its view')
    record.origin = url.origin
    record.pid = resolved.pid
    record.url = resolved.url
    await record.view.webContents.loadURL(url.href)
  }
  owner(event) {
    if (event.senderFrame !== event.sender.mainFrame) return
    for (const record of this.items.values()) {
      if (record.view.webContents !== event.sender) continue
      try { if (record.origin === new URL(event.senderFrame.url).origin) return record } catch {}

    }
  }
  get(extension, view) { return this.items.get(key(extension, view)) }
  cancelPendingHide(id) {
    const pending = this.hideTimers.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.hideTimers.delete(id)
  }
  nextGeneration(id, intent) {
    const generation = ++this.seq
    this.generations.set(id, generation)
    this.intents.set(id, intent)
    return generation
  }
  isCurrentShow(id, generation) {
    return !this.destroyed && this.generations.get(id) === generation && this.intents.get(id) === 'show'
  }
  isCreateAborted(id) {
    return this.destroyed || this.intents.get(id) === 'hide'
  }
  async createView({ id, extension, view, bounds, fragment, parent }) {
    if (this.isCreateAborted(id)) return null
    const resolved = await this.engine.invoke('extension_resolve_view', { extension, view })
    if (this.isCreateAborted(id)) return null
    const backend = extensionUrl(resolved.url)
    const url = await this.viewUrl(extension, backend)
    if (this.isCreateAborted(id)) return null
    if (fragment != null) url.hash = fragment
    const contribution = resolved.contribution
    const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
    const config = viewEmbedConfig(extension, view, contribution, platform)
    const extensionSession = session.fromPartition('persist:kode-extensions')
    await (this.extensionProxy ??= configureExtensionProxy(extensionSession).catch(error => {
      this.extensionProxy = undefined
      throw error
    }))
    if (this.isCreateAborted(id)) return null
    let bootId
    if (config.localDsh) {
      const configDir = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
        : process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
      const connection = process.env.KODE_WORKBENCH_CONNECTION || (configDir && join(configDir, 'kode', 'workbench-connection.json'))
      const owner = connection && await readFile(connection + '.dsh-view.json', 'utf8').then(JSON.parse).catch(() => null)
      if (this.isCreateAborted(id)) return null
      try {
        if (new URL(owner?.url).origin === backend.origin && /^[a-f0-9-]{36}$/i.test(owner?.bootId)) bootId = owner.bootId
      } catch {}
      const prepare = (this.extensionAssets ?? Promise.resolve()).catch(() => {}).then(async () => {
        if (this.destroyed) return
        const installed = (await this.engine.invoke('extension_list')).find(row => row.id === extension)
        if (this.destroyed) return
        if (!installed) throw new Error('DSH extension metadata unavailable')
        const build = await readFile(join(installed.dir, 'vendor/kode-dsh.json'), 'utf8')
          .then(JSON.parse).catch(() => null)
        if (this.destroyed) return
        this.bundleCommit = /^[a-f0-9]{7,64}$/i.test(build?.commit ?? '') ? build.commit : undefined
        if (await prepareExtensionAssets(extensionSession, join(app.getPath('userData'), 'dsh-extension-assets.sha256'),
          { version: app.getVersion(), extension: installed })) {
          console.info('DSH extension version changed; cleared cached assets')
        }
      })
      this.extensionAssets = prepare
      await prepare
    }
    if (this.isCreateAborted(id)) return null
    const embed = (await readFile(this.paths.embed, 'utf8')).replace('__KODE_EMBED_CONFIG__', JSON.stringify(config))
    if (this.isCreateAborted(id)) return null
    const initialFullscreen = config.localDsh && !this.window.isDestroyed?.() && Boolean(
      this.window.isFullScreen?.() || this.window.isSimpleFullScreen?.(),
    )
    const native = new WebContentsView({
      webPreferences: { backgroundThrottling: true, preload: join(this.paths.shell, 'extension-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: extensionSession, additionalArguments: ['--kode-embed-attributes=' + encodeURIComponent(JSON.stringify(config.attributes)), ...(config.localDsh ? ['--kode-dsh-resource-timing', `--kode-window-chrome-fullscreen=${initialFullscreen ? '1' : '0'}`] : [])] },
    })
    // Native children cover the GUI's startup progress. Attach at the target
    // size but keep the view and its overlays hidden until the document is ready.
    native.setVisible(false)
    const createdAt = this.now()
    const current = {
      extension,
      name: view,
      localDsh: config.localDsh,
      view: native,
      origin: url.origin,
      url: resolved.url,
      pid: resolved.pid,
      direct: url.origin === backend.origin,
      visible: false,
      shownOnce: false,
      bounds,
      parent,
      fragment,
      currentRoute: fragment ?? null,
      bootId,
      metrics: { createdAt, loadStartedAt: undefined, domReadyAt: undefined, finishLoadAt: undefined, firstShowAt: undefined },
    }
    this.items.set(id, current)
    this.window.contentView.addChildView(native)
    native.setBounds(bounds)
    const contents = native.webContents
    if (config.localDsh) {
      let htmlFullScreen = false
      const readPowerState = () => {
        const onBattery = Boolean(powerMonitor.isOnBatteryPower?.())
        const rawThermal = typeof powerMonitor.getCurrentThermalState === 'function'
          ? powerMonitor.getCurrentThermalState()
          : 'unknown'
        const thermalState = ['nominal', 'fair', 'serious', 'critical'].includes(rawThermal)
          ? rawThermal
          : 'unknown'
        return { onBattery, thermalState }
      }
      const updatePower = () => {
        if (!contents.isDestroyed()) contents.send('kode:power', readPowerState())
      }
      const resume = () => {
        if (contents.isDestroyed()) return
        updatePower()
        contents.send('kode:system-resume')
      }
      const updateWindowChrome = () => {
        if (contents.isDestroyed() || this.window.isDestroyed?.()) return
        // isSimpleFullScreen does not emit enter/leave-full-screen; read it as a
        // fallback on dom-ready reloads and alongside other fullscreen transitions.
        const fullscreen = Boolean(
          this.window.isFullScreen?.() || this.window.isSimpleFullScreen?.() || htmlFullScreen,
        )
        contents.send('kode:window-chrome', {
          fullscreen,
          trafficLights: process.platform === 'darwin' && !fullscreen,
        })
      }
      const onEnterHtmlFullScreen = () => {
        htmlFullScreen = true
        updateWindowChrome()
      }
      const onLeaveHtmlFullScreen = () => {
        htmlFullScreen = false
        updateWindowChrome()
      }
      const onPageTitleUpdated = (_event, title) => {
        if (this.destroyed || !current.visible || this.intents.get(id) !== 'show' || this.window.isDestroyed?.()) return
        if (typeof this.window.setTitle === 'function') this.window.setTitle(sanitizeWindowTitle(title))
      }
      contents.on('dom-ready', updatePower)
      contents.on('dom-ready', updateWindowChrome)
      contents.on('page-title-updated', onPageTitleUpdated)
      this.window.on?.('enter-full-screen', updateWindowChrome)
      this.window.on?.('leave-full-screen', updateWindowChrome)
      this.window.on?.('enter-html-full-screen', onEnterHtmlFullScreen)
      this.window.on?.('leave-html-full-screen', onLeaveHtmlFullScreen)
      powerMonitor.on('resume', resume)
      powerMonitor.on('on-battery', updatePower)
      powerMonitor.on('on-ac', updatePower)
      powerMonitor.on('thermal-state-change', updatePower)
      contents.once('destroyed', () => {
        contents.off('dom-ready', updatePower)
        contents.off('dom-ready', updateWindowChrome)
        contents.off('page-title-updated', onPageTitleUpdated)
        this.window.off?.('enter-full-screen', updateWindowChrome)
        this.window.off?.('leave-full-screen', updateWindowChrome)
        this.window.off?.('enter-html-full-screen', onEnterHtmlFullScreen)
        this.window.off?.('leave-html-full-screen', onLeaveHtmlFullScreen)
        powerMonitor.off('on-battery', updatePower)
        powerMonitor.off('on-ac', updatePower)
        powerMonitor.off('thermal-state-change', updatePower)
        powerMonitor.off('resume', resume)
      })
    }
    this.log('create', current, { phase: 'electron-load', elapsedMs: 0 })
    contents.on('render-process-gone', (_event, details) => {
      this.log('render-process-gone', current, { phase: 'electron-load', ...viewTiming(current, this.now()), reason: details.reason, exitCode: details.exitCode })
    })
    contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      this.log('did-fail-load', current, { phase: 'electron-load', ...viewTiming(current, this.now()), code, mainFrame })
    })
    contents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
      if (level === 'error' && allowConsoleErrorDiagnostic(current, this.now())) {
        this.log('console-error', current, { ...rendererError(message, sourceId, { maxFrames: CONSOLE_ERROR_MAX_FRAMES }), line: lineNumber })
      }
    })
    const allowed = candidate => { try { return new URL(candidate).origin === current.origin } catch { return false } }
    contents.on('will-navigate', (event, candidate) => { if (!allowed(event.url ?? candidate)) event.preventDefault() })
    if (config.localDsh) guardSubframeNavigation(contents, () => current.origin)
    contents.on('will-redirect', (event, candidate) => {
      if (config.localDsh && event.isMainFrame === false) return
      if (!allowed(event.url ?? candidate)) event.preventDefault()
    })
    contents.setWindowOpenHandler(details => {
      const island = this.desktop.windowOpen(current, details)
      if (island) return island
      if (previewAllowed(current, details.url) && !details.postBody) {
        current.preview?.destroy()
        const preview = new BrowserWindow({ parent: this.window, width: 960, height: 720,
          webPreferences: { session: extensionSession, sandbox: true, contextIsolation: true, nodeIntegration: false } })
        current.preview = preview
        const wc = preview.webContents
        wc.setWindowOpenHandler(() => ({ action: 'deny' }))
        const guard = (event, target) => { if (!previewAllowed(current, event.url ?? target)) event.preventDefault() }
        wc.on('will-navigate', guard)
        wc.on('will-redirect', guard)
        preview.on('closed', () => { if (current.preview === preview) current.preview = null })
        void preview.loadURL(details.url).catch(() => { if (!preview.isDestroyed()) preview.destroy() })
        return { action: 'deny' }
      }
      // Explicit page links use the system browser; never give them a Kode preload.
      if (/^https?:\/\//.test(details.url) && new URL(details.url).origin !== current.origin) void shell.openExternal(details.url)
      return { action: 'deny' }
    })
    contents.on('did-create-window', (child, details) => this.desktop.childCreated(current, child, details))
    let documentReady
    const earlyShow = config.localDsh ? new Promise(resolve => { documentReady = resolve }) : null
    contents.on('dom-ready', () => {
      if (this.destroyed || contents.isDestroyed()) return
      const now = this.now()
      current.metrics.domReadyAt ??= now
      this.log('dom-ready', current, { phase: 'electron-load', ...viewTiming(current, now) })
      if (!contents.isDestroyed()) void contents.executeJavaScript(embed).catch(console.warn)
      if (config.localDsh && !contents.isDestroyed()) void contents.executeJavaScript(captionColorReporter).catch(console.warn)
      documentReady?.()
    })
    contents.on('did-finish-load', () => {
      const now = this.now()
      current.metrics.finishLoadAt ??= now
      this.log('did-finish-load', current, { phase: 'electron-load', ...viewTiming(current, now) })
      if (config.localDsh) {
        void contents.executeJavaScript(`(() => {
          const navigation = performance.getEntriesByType('navigation')[0]
          if (!navigation?.loadEventStart) return null
          const completed = performance.getEntriesByType('resource')
            .filter(entry => entry.responseEnd > 0 && entry.responseEnd <= navigation.loadEventStart)
          const latest = completed.toSorted((a, b) => b.responseEnd - a.responseEnd).slice(0, 15)
          const longest = completed.filter(entry => !latest.includes(entry))
            .sort((a, b) => b.duration - a.duration).slice(0, 5)
          return {
            loadEventStart: navigation.loadEventStart,
            documentResponseEnd: navigation.responseEnd,
            domContentLoadedEnd: navigation.domContentLoadedEventEnd,
            resources: [...latest, ...longest].map(({ name, initiatorType, startTime, duration, responseEnd }) =>
              ({ name, initiatorType, startTime, duration, responseEnd })),
          }
        })()`).then(sample => {
          const details = resourceTimingDiagnostics(sample)
          if (details && !this.destroyed && !contents.isDestroyed())
            this.log('dsh-load-resources', current, { ...details, ...viewTiming(current, now) })
        }).catch(() => {})
      }
      // The GUI's startup update check can post before this WebContents exists,
      // and views.post() drops those messages. Ask the GUI to re-send the update
      // state once the DSH page can receive host messages; a reload needs it again.
      if (config.localDsh && !this.destroyed && !this.window.webContents.isDestroyed())
        this.window.webContents.send('kode:event', 'extension-view-action', {
          extension, view, action: 'app-update-state', params: {},
        })
    })
    contents.on('did-navigate-in-page', (_event, candidateUrl, isMainFrame) => {
      if (isMainFrame === false) return
      const now = this.now()
      const fromRoute = diagnosticRoute(current.currentRoute ?? current.fragment)
      const toRoute = diagnosticRoute(candidateUrl)
      if (typeof candidateUrl === 'string') {
        try {
          const parsed = new URL(candidateUrl)
          current.currentRoute = parsed.hash.replace(/^#/, '') || parsed.pathname
        } catch {}
      }
      this.log('did-navigate-in-page', current, {
        phase: 'navigation',
        ...viewTiming(current, now),
        ...(fromRoute && fromRoute !== toRoute ? { fromRoute } : {}),
        ...(toRoute ? { route: toRoute } : {}),
        mainFrame: true,
      })
    })
    current.metrics.loadStartedAt = this.now()
    const fullLoad = contents.loadURL(url.href).catch(error => {
      this.log('load-rejected', current, { phase: 'electron-load', ...viewTiming(current, this.now()), ...rendererError(error.stack) })
      if (this.items.get(id) === current) this.close(current)
      else if (this.destroyed && !contents.isDestroyed()) contents.close()
      throw error
    })
    // DSH hydrates before the window load event. Slow subresources must
    // not keep the native view behind the shell's progress screen.
    const showReady = earlyShow ? Promise.race([earlyShow, fullLoad]) : fullLoad
    current.loading = showReady.finally(() => { current.loading = undefined })
    current.loading.catch(() => {})
    return current
  }
  async applyFragment(current, fragment) {
    const fromRoute = diagnosticRoute(current.currentRoute ?? current.fragment)
    await current.view.webContents.executeJavaScript(`location.hash = ${JSON.stringify(fragment)}`)
    current.fragment = fragment
    current.currentRoute = fragment
    const toRoute = diagnosticRoute(fragment)
    this.log('route-change', current, {
      phase: 'navigation',
      ...viewTiming(current, this.now()),
      ...(fromRoute && fromRoute !== toRoute ? { fromRoute } : {}),
      ...(toRoute ? { route: toRoute } : {}),
    })
  }
  async show({ extension, view, rect, fragment, hostExtension, hostView, restack }) {
    if (this.destroyed) return
    const id = key(extension, view)
    const parent = hostExtension ? this.get(hostExtension, hostView) : null
    if (hostExtension && !parent?.visible) throw new Error('Host view is not open')
    const bounds = viewBounds(rect, parent?.view.getBounds())
    const wasHiding = this.intents.get(id) === 'hide'
    this.cancelPendingHide(id)
    const generation = this.nextGeneration(id, 'show')
    let current = this.items.get(id)
    // Reordering an existing view must preserve its renderer and in-flight load.
    // The Rust engine resolves the manifest and starts the backend. Geometry
    // updates of an already visible view never execute business RPC.
    if (!current) {
      let creating = this.creating.get(id)
      const joinedCreate = Boolean(creating)
      if (!creating) {
        creating = this.createView({ id, extension, view, bounds, fragment, parent })
          .finally(() => { if (this.creating.get(id) === creating) this.creating.delete(id) })
        this.creating.set(id, creating)
      }
      current = await creating
      if (this.destroyed) {
        if (current) this.close(current)
        return
      }
      if (!current || !this.isCurrentShow(id, generation)) return
      await current.loading
      if (!this.isCurrentShow(id, generation)) return
      if (joinedCreate && fragment != null && fragment !== current.fragment) {
        await this.applyFragment(current, fragment)
      }
    } else {
      await current.loading
      if (!this.isCurrentShow(id, generation)) return
      if (fragment != null) {
        await this.applyFragment(current, fragment)
      }
    }
    if (!this.isCurrentShow(id, generation)) return
    const wasVisible = current.visible
    const initial = !current.shownOnce
    const parentChanged = current.parent !== parent
    const boundsChanged = !sameBounds(current.bounds, bounds)
    const shouldRestack = Boolean(restack) || !wasVisible || parentChanged
    current.visible = true
    current.shownOnce = true
    current.parent = parent
    if (boundsChanged) {
      current.view.setBounds(bounds)
      current.bounds = bounds
    }
    if (shouldRestack) {
      current.view.setVisible(true)
      this.window.contentView.addChildView(current.view)
    }
    if (
      current.localDsh
      && (!wasVisible || wasHiding)
      && this.intents.get(id) === 'show'
      && !this.destroyed
      && !this.window.isDestroyed?.()
      && !current.view.webContents.isDestroyed()
    ) {
      const title = typeof current.view.webContents.getTitle === 'function' ? current.view.webContents.getTitle() : ''
      if (typeof this.window.setTitle === 'function') this.window.setTitle(sanitizeWindowTitle(title))
    }
    if (restack || initial || !wasVisible) {
      const now = this.now()
      this.log(restack ? 'restack' : 'show', current, {
        phase: 'electron-load',
        ...viewTiming(current, now),
        ...(initial && !restack ? { initial: true } : {}),
      })
      current.metrics.firstShowAt ??= now
    }
    if (shouldRestack || boundsChanged || initial) {
      this.desktop.refresh()
      this.syncOverlays()
    }
  }
  commitHide(id, generation, { focusWindow = false } = {}) {
    if (this.destroyed || this.generations.get(id) !== generation || this.intents.get(id) !== 'hide') return
    const record = this.items.get(id)
    const wasVisible = Boolean(record?.visible)
    if (record && wasVisible) {
      this.log('hide', record, { phase: 'electron-load', ...viewTiming(record, this.now()) })
      record.visible = false
      record.view.setVisible(false)
      this.browser.hideOwner(record)
      this.desktop.hideOwner(record)
      this.syncOverlays()
    }
    if ((focusWindow || wasVisible) && ![...this.items.values()].some(item => item.visible)) {
      this.window.webContents.focus()
    }
  }
  hide(extension, view, options = {}) {
    if (this.destroyed) return
    const known = new Set([...this.items.keys(), ...this.creating.keys(), ...this.generations.keys()])
    const matching = [...known].filter(id => {
      const [e, v] = JSON.parse(id)
      return (!extension || e === extension) && (!view || v === view)
    })
    if (!matching.length) {
      if (!extension) this.window.webContents.focus()
      return
    }
    const immediate = Boolean(options?.immediate) || this.hideDebounceMs <= 0
    for (const id of matching) {
      this.cancelPendingHide(id)
      const generation = this.nextGeneration(id, 'hide')
      if (immediate) {
        this.commitHide(id, generation, { focusWindow: !extension })
      } else {
        const timer = setTimeout(() => {
          if (this.hideTimers.get(id)?.generation === generation) this.hideTimers.delete(id)
          this.commitHide(id, generation, { focusWindow: !extension })
        }, this.hideDebounceMs)
        this.hideTimers.set(id, { timer, generation })
      }
    }
  }
  close(record) {
    if (!record) return
    const id = key(record.extension, record.name)
    this.cancelPendingHide(id)
    this.generations.delete(id)
    this.intents.delete(id)
    this.log('close', record, { phase: 'electron-load', ...viewTiming(record, this.now()) })
    clearTimeout(record.recoveryTimer)
    this.items.delete(id)
    record.preview?.destroy()
    this.browser.closeOwner(record)
    this.desktop.closeOwner(record)
    this.window.contentView.removeChildView(record.view)
    if (!record.view.webContents.isDestroyed()) record.view.webContents.close()
    this.syncOverlays()
  }
  syncOverlays() {
    const covered = Boolean(this.get('kode.new-ui', 'dsh')?.visible)
    const gui = this.window.webContents
    if (covered !== Boolean(this.covered) && !gui.isDestroyed()) {
      this.covered = covered
      gui.setBackgroundThrottling(true)
      gui.send('kode:coverage', covered)
    }
    for (const record of this.items.values()) {
      record.blocked = [...this.items.values()].some(child => child.visible && child.parent === record)
      this.browser.restack(record)
    }
  }
  closeExtension(id) {
    this.hide(id, undefined, { immediate: true })
    for (const record of [...this.items.values()]) if (record.extension === id) this.close(record)
  }
  async diagnose(record, params) {
    if (params.event === 'remote-session' && record.extension === 'kode.new-ui' && record.name === 'dsh') {
      if (typeof params.bootId === 'string' && /^[a-f0-9-]{36}$/i.test(params.bootId)) record.bootId = params.bootId
      remoteScope(record, params)
      return this.log('remote-session', record)
    }
    if (params.event === WALLPAPER_DIAGNOSTIC_EVENT) {
      if (record.extension !== 'kode.new-ui' || record.name !== 'dsh') return
      const details = wallpaperDiagnostics(params)
      const now = this.now()
      if (!details || !allowWallpaperDiagnostic(record, now)) return
      return this.log(WALLPAPER_DIAGNOSTIC_EVENT, record, {
        ...details,
        ...viewTiming(record, now),
      })
    }
    if (FIRST_INTERACTION_EVENTS.has(params.event)) {
      return this.log(params.event, record, {
        ...startupDiagnostics(params),
        ...viewTiming(record, this.now()),
      })
    }
    const event = RENDERER_ERROR_EVENTS.has(params.event)
      ? params.event : 'view-diag'
    this.log(event, record, rendererError(params.message))
    if (record.extension === 'kode.new-ui' && record.name === 'dsh' && params.event === 'stylesheet-load-failed') {
      try {
        if (await recoverExtensionStyles(record)) console.warn('DSH stylesheet load failed; cleared asset caches and reloaded once')
      } catch (error) { console.warn('DSH stylesheet cache recovery failed:', error.message) }
    }
  }
  async post({ extension, view, message }) {
    const record = this.get(extension, view)
    if (!record) return false
    await record.view.webContents.executeJavaScript(`window.__kodeHostReceive?.(${JSON.stringify(message)})`)
    return true
  }
  async eval({ extension, view, script }) {
    const record = this.get(extension, view)
    if (!record) return false
    await record.view.webContents.executeJavaScript(script)
    return true
  }
  destroy() {
    this.destroyed = true
    for (const id of [...this.hideTimers.keys()]) this.cancelPendingHide(id)
    this.generations.clear()
    this.intents.clear()
    this.creating.clear()
    for (const record of [...this.items.values()]) this.close(record)
    // Release the stable port at once so the next launch can bind it.
    void this.dshOrigin?.close().catch(() => {})
  }
}
