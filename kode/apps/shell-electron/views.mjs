import { previewAllowed } from './web-policy.mjs'
import { BrowserWindow, powerMonitor, WebContentsView, app, session, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createViewDiagnostics, rendererError, remoteScope } from './view-diagnostics.mjs'
import { configureExtensionProxy, prepareExtensionAssets, recoverExtensionStyles } from './extension-session.mjs'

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
const key = (extension, view) => JSON.stringify([extension, view])
export class Views {
  constructor(window, engine, paths, desktop, browser) {
    Object.assign(this, { window, engine, paths, desktop, browser })
    this.items = new Map()
    this.pending = new Map()
    this.log = createViewDiagnostics(join(app.getPath('userData'), 'view-diagnostics.jsonl'), () => ({
      version: app.getVersion(), bundle: this.bundleCommit, enginePid: this.engine.child?.pid,
    }))
  }
  owner(event) {
    if (event.senderFrame !== event.sender.mainFrame) return
    for (const record of this.items.values()) {
      if (record.view.webContents !== event.sender) continue
      try { if (record.origin === new URL(event.senderFrame.url).origin) return record } catch {}

    }
  }
  get(extension, view) { return this.items.get(key(extension, view)) }
  async show({ extension, view, rect, fragment, hostExtension, hostView, restack }) {
    const id = key(extension, view)
    const parent = hostExtension ? this.get(hostExtension, hostView) : null
    if (hostExtension && !parent?.visible) throw new Error('Host view is not open')
    const bounds = viewBounds(rect, parent?.view.getBounds())
    const generation = Symbol()
    this.pending.set(id, generation)
    let current = this.items.get(id)
    // Reordering an existing view must preserve its renderer and in-flight load.
    // The Rust engine resolves the manifest and starts the backend. Geometry
    // updates of an already visible view never execute business RPC.
    if (!current) {
      const resolved = await this.engine.invoke('extension_resolve_view', { extension, view })
      if (this.pending.get(id) !== generation) return
      const url = extensionUrl(resolved.url)
      if (fragment != null) url.hash = fragment
      const contribution = resolved.contribution
      const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
      const config = { platform, localDsh: extension === 'kode.new-ui' && view === 'dsh', drag: contribution.drag_region, attributes: { ...contribution.html_attributes?.['*'], ...contribution.html_attributes?.[platform] } }
      const extensionSession = session.fromPartition('persist:kode-extensions')
      await (this.extensionProxy ??= configureExtensionProxy(extensionSession).catch(error => {
        this.extensionProxy = undefined
        throw error
      }))
      let bootId
      if (config.localDsh) {
        const configDir = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
          : process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
        const connection = process.env.KODE_WORKBENCH_CONNECTION ?? (configDir && join(configDir, 'kode', 'workbench-connection.json'))
        const owner = connection && await readFile(connection + '.dsh-view.json', 'utf8').then(JSON.parse).catch(() => null)
        try {
          if (new URL(owner?.url).origin === url.origin && /^[a-f0-9-]{36}$/i.test(owner?.bootId)) bootId = owner.bootId
        } catch {}
        const prepare = (this.extensionAssets ?? Promise.resolve()).catch(() => {}).then(async () => {
          const installed = (await this.engine.invoke('extension_list')).find(row => row.id === extension)
          if (!installed) throw new Error('DSH extension metadata unavailable')
          const build = await readFile(join(installed.dir, 'vendor/kode-dsh.json'), 'utf8')
            .then(JSON.parse).catch(() => null)
          this.bundleCommit = /^[a-f0-9]{7,64}$/i.test(build?.commit ?? '') ? build.commit : undefined
          if (await prepareExtensionAssets(extensionSession, join(app.getPath('userData'), 'dsh-extension-assets.sha256'),
            { version: app.getVersion(), extension: installed })) {
            console.info('DSH extension version changed; cleared cached assets')
          }
        })
        this.extensionAssets = prepare
        await prepare
      }
      if (this.pending.get(id) !== generation) return
      const embed = (await readFile(this.paths.embed, 'utf8')).replace('__KODE_EMBED_CONFIG__', JSON.stringify(config))
      if (this.pending.get(id) !== generation) return
      const native = new WebContentsView({
        webPreferences: { backgroundThrottling: true, preload: join(this.paths.shell, 'extension-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: extensionSession, additionalArguments: ['--kode-embed-attributes=' + Buffer.from(JSON.stringify(config.attributes)).toString('base64url')] },
      })
      // Native children cover the GUI's startup progress. Attach at the target
      // size but keep the view and its overlays hidden until navigation finishes.
      native.setVisible(false)
      native.setBounds(bounds)
      current = { extension, name: view, view: native, origin: url.origin, url: resolved.url, visible: false, parent, fragment, bootId }
      this.items.set(id, current)
      this.window.contentView.addChildView(native)
      const contents = native.webContents
      if (config.localDsh) {
        const updatePower = () => {
          if (!contents.isDestroyed()) contents.send('kode:power', powerMonitor.isOnBatteryPower())
        }
        contents.on('dom-ready', updatePower)
        powerMonitor.on('on-battery', updatePower)
        powerMonitor.on('on-ac', updatePower)
        contents.once('destroyed', () => {
          powerMonitor.off('on-battery', updatePower)
          powerMonitor.off('on-ac', updatePower)
        })
      }
      this.log('create', current)
      contents.on('render-process-gone', (_event, details) => {
        this.log('render-process-gone', current, { reason: details.reason, exitCode: details.exitCode })
      })
      contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
        this.log('did-fail-load', current, { code, mainFrame })
      })
      contents.on('console-message', ({ level, message, lineNumber }) => {
        if (level === 'error') this.log('console-error', current, { ...rendererError(message), line: lineNumber })
      })
      const allowed = candidate => { try { return new URL(candidate).origin === url.origin } catch { return false } }
      contents.on('will-navigate', (event, candidate) => { if (!allowed(event.url ?? candidate)) event.preventDefault() })
      contents.on('will-redirect', (event, candidate) => { if (!allowed(event.url ?? candidate)) event.preventDefault() })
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
        if (/^https?:\/\//.test(details.url) && new URL(details.url).origin !== url.origin) void shell.openExternal(details.url)
        return { action: 'deny' }
      })
      contents.on('did-create-window', (child, details) => this.desktop.childCreated(current, child, details))
      contents.on('dom-ready', () => { if (!contents.isDestroyed()) void contents.executeJavaScript(embed).catch(console.warn) })
      current.loading = contents.loadURL(url.href).catch(error => {
        this.log('load-rejected', current, rendererError(error.stack))
        if (this.items.get(id) === current) this.close(current)
        throw error
      }).finally(() => { current.loading = undefined })
      await current.loading
    } else {
      await current.loading
      if (this.pending.get(id) !== generation) return
      if (fragment != null) {
        await current.view.webContents.executeJavaScript(`location.hash = ${JSON.stringify(fragment)}`)
        current.fragment = fragment
      }
    }
    if (this.pending.get(id) !== generation) return
    this.pending.delete(id)
    this.log(restack ? 'restack' : 'show', current)
    current.visible = true
    current.parent = parent
    current.view.setBounds(bounds)
    this.window.contentView.addChildView(current.view)
    current.view.setVisible(true)
    this.desktop.refresh()
    this.syncOverlays()
  }
  hide(extension, view) {
    for (const id of this.pending.keys()) {
      const [e, v] = JSON.parse(id)
      if ((!extension || e === extension) && (!view || v === view)) this.pending.delete(id)
    }
    for (const record of this.items.values()) {
      if ((!extension || record.extension === extension) && (!view || record.name === view)) {
        this.log('hide', record)
        record.visible = false
        record.view.setVisible(false)
        this.browser.hideOwner(record)
        this.desktop.hideOwner(record)
      }
    }
    this.syncOverlays()
    if (!extension) this.window.webContents.focus()
  }
  close(record) {
    if (!record) return
    this.log('close', record)
    const id = key(record.extension, record.name)
    this.pending.delete(id)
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
    this.hide(id)
    for (const record of [...this.items.values()]) if (record.extension === id) this.close(record)
  }
  async diagnose(record, params) {
    if (params.event === 'remote-session' && record.extension === 'kode.new-ui' && record.name === 'dsh') {
      if (typeof params.bootId === 'string' && /^[a-f0-9-]{36}$/i.test(params.bootId)) record.bootId = params.bootId
      remoteScope(record, params)
      return this.log('remote-session', record)
    }
    const event = ['js-error', 'unhandledrejection', 'blank-page', 'stylesheet-load-failed', 'token-form-cooldown'].includes(params.event)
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
  destroy() { this.pending.clear(); for (const record of [...this.items.values()]) this.close(record) }
}
