import { WebContentsView, app, session, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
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
    if (restack && current) { this.close(current); current = undefined }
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
      if (config.localDsh) {
        const prepare = (this.extensionAssets ?? Promise.resolve()).catch(() => {}).then(async () => {
          const installed = (await this.engine.invoke('extension_list')).find(row => row.id === extension)
          if (!installed) throw new Error('DSH extension metadata unavailable')
          if (await prepareExtensionAssets(extensionSession, join(app.getPath('userData'), 'dsh-extension-assets.sha256'),
            { version: app.getVersion(), extension: installed })) {
            console.info('DSH extension version changed; cleared cached assets')
          }
        })
        this.extensionAssets = prepare
        await prepare
      }
      if (this.pending.get(id) !== generation) return
      const native = new WebContentsView({
        webPreferences: { preload: join(this.paths.shell, 'extension-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: extensionSession, additionalArguments: ['--kode-embed-attributes=' + Buffer.from(JSON.stringify(config.attributes)).toString('base64url')] },
      })
      current = { extension, name: view, view: native, origin: url.origin, url: resolved.url, visible: true, parent }
      this.items.set(id, current)
      this.window.contentView.addChildView(native)
      native.setBounds(bounds)
      const contents = native.webContents
      const allowed = candidate => { try { return new URL(candidate).origin === url.origin } catch { return false } }
      contents.on('will-navigate', (event, candidate) => { if (!allowed(event.url ?? candidate)) event.preventDefault() })
      contents.on('will-redirect', (event, candidate) => { if (!allowed(event.url ?? candidate)) event.preventDefault() })
      contents.setWindowOpenHandler(details => {
        const island = this.desktop.windowOpen(current, details)
        if (island) return island
        // Explicit page links use the system browser; never give them a Kode preload.
        if (/^https?:\/\//.test(details.url) && new URL(details.url).origin !== url.origin) void shell.openExternal(details.url)
        return { action: 'deny' }
      })
      contents.on('did-create-window', (child, details) => this.desktop.childCreated(current, child, details))
      const embed = (await readFile(this.paths.embed, 'utf8')).replace('__KODE_EMBED_CONFIG__', JSON.stringify(config))
      contents.on('dom-ready', () => { if (!contents.isDestroyed()) void contents.executeJavaScript(embed).catch(console.warn) })
      await contents.loadURL(url.href).catch(error => {
        if (this.items.get(id) === current) this.close(current)
        throw error
      })
      if (!contents.isDestroyed()) await contents.executeJavaScript(embed).catch(console.warn)
      if (this.pending.get(id) !== generation) return
    } else if (fragment != null) {
      await current.view.webContents.executeJavaScript(`location.hash = ${JSON.stringify(fragment)}`)
    }
    if (this.pending.get(id) !== generation) return
    current.visible = true
    current.parent = parent
    current.view.setBounds(bounds)
    current.view.setVisible(true)
    this.window.contentView.addChildView(current.view)
    this.desktop.refresh()
    this.syncOverlays()
  }
  hide(extension, view) {
    for (const [id, generation] of this.pending) {
      const [e, v] = JSON.parse(id)
      if ((!extension || e === extension) && (!view || v === view)) this.pending.delete(id)
    }
    for (const record of this.items.values()) {
      if ((!extension || record.extension === extension) && (!view || record.name === view)) {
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
    this.items.delete(key(record.extension, record.name))
    this.browser.closeOwner(record)
    this.desktop.closeOwner(record)
    this.window.contentView.removeChildView(record.view)
    if (!record.view.webContents.isDestroyed()) record.view.webContents.close()
    this.syncOverlays()
  }
  syncOverlays() {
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
    console.info('extension', record.extension, String(params.message ?? '').slice(0, 500))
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
  destroy() { for (const record of [...this.items.values()]) this.close(record) }
}
