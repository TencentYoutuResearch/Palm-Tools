import { requestMedia } from './web-policy.mjs'
/** User-facing embedded Chromium pages. Deliberately no preload, Node, agent
 * control or shared cookies with the extension/UI partition. */
import { WebContentsView, session, dialog } from 'electron'
import { viewBounds } from './views.mjs'

export function browserUrl(raw) {
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Sidebar browser accepts HTTP(S) pages only')
  return url.href
}
export class SidebarBrowser {
  constructor(window) {
    this.window = window
    this.pages = new Map()
    const isolated = session.fromPartition('persist:kode-sidebar-browser')
    isolated.setPermissionRequestHandler((wc, permission, callback, details) => {
      const page = [...this.pages.values()].find(item => item.view.webContents === wc)
      requestMedia(page, wc, permission, details, options => dialog.showMessageBox(window, options))
        .then(callback, () => callback(false))
    })
    isolated.setPermissionCheckHandler(() => false)
  }
  ownerPages(owner) { return [...this.pages.values()].filter(page => page.owner === owner) }
  state(page, error) {
    const wc = page.view.webContents
    const value = { id: page.id, url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(), error }
    if (!page.owner.view.webContents.isDestroyed()) page.owner.view.webContents.send('kode-browser:state', value)
    return value
  }
  async command(owner, action, data) {
    if (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh') throw new Error('Browser is only available to the DSH view')
    if (typeof data.id !== 'string' || data.id.length > 100) throw new Error('Invalid browser page id')
    let page = this.pages.get(data.id)
    if (page && page.owner !== owner) throw new Error('Browser page belongs to another view')
    if (action === 'create') {
      if (page) return this.state(page)
      if (this.pages.size >= 32) throw new Error('Too many sidebar browser pages')
      const url = browserUrl(data.url)
      const view = new WebContentsView({ webPreferences: { partition: 'persist:kode-sidebar-browser', sandbox: true, contextIsolation: true, nodeIntegration: false } })
      page = { id: data.id, owner, view, rect: null }
      this.pages.set(page.id, page)
      this.window.contentView.addChildView(view)
      view.setVisible(false)
      const contents = view.webContents
      const allow = (event, candidate) => { try { browserUrl(event.url ?? candidate) } catch { event.preventDefault() } }
      contents.on('will-navigate', allow)
      contents.on('will-redirect', allow)
      contents.setWindowOpenHandler(({ url }) => {
        try { void contents.loadURL(browserUrl(url)).catch(() => {}) } catch {}
        return { action: 'deny' }
      })
      for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) contents.on(event, () => this.state(page))
      contents.on('did-fail-load', (_event, code, description, _url, main) => { if (main && code !== -3) this.state(page, description) })
      contents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && (input.key === 'Escape' || ((input.meta || input.control) && input.key.toLowerCase() === 'l'))) {
          event.preventDefault()
          owner.view.webContents.focus()
          owner.view.webContents.send('kode-browser:state', { id: page.id, focusAddress: true })
        }
      })
      void contents.loadURL(url).catch(error => this.state(page, error.message))
      return this.state(page)
    }
    if (!page) throw new Error('Browser page is closed')
    const wc = page.view.webContents
    switch (action) {
      case 'bounds':
        page.rect = data.rect
        this.restack(owner); break
      case 'hide':
        page.rect = null; page.view.setVisible(false); break
      case 'navigate':
        void wc.loadURL(browserUrl(data.url)).catch(error => this.state(page, error.message)); break
      case 'back': if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); break
      case 'forward': if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); break
      case 'reload': wc.reload(); break
      case 'close': this.close(page); return {}
      default: throw new Error('Unsupported browser action')
    }
    return this.state(page)
  }
  restack(owner) {
    for (const page of this.ownerPages(owner)) {
      if (!owner.visible || owner.blocked || !page.rect) { page.view.setVisible(false); continue }
      const outer = owner.view.getBounds()
      // DOM rects are CSS pixels; native view bounds are DIP.
      const zoom = owner.view.webContents.getZoomFactor()
      const bounds = viewBounds({
        x: page.rect.x * zoom,
        y: page.rect.y * zoom,
        width: page.rect.width * zoom,
        height: page.rect.height * zoom,
      }, outer)
      const left = Math.max(outer.x, bounds.x), top = Math.max(outer.y, bounds.y)
      const width = Math.min(outer.x + outer.width, bounds.x + bounds.width) - left
      const height = Math.min(outer.y + outer.height, bounds.y + bounds.height) - top
      if (width <= 0 || height <= 0) { page.view.setVisible(false); continue }
      page.view.setBounds({ x: left, y: top, width, height })
      this.window.contentView.addChildView(page.view)
      page.view.setVisible(true)
    }
  }
  hideOwner(owner) { for (const page of this.ownerPages(owner)) page.view.setVisible(false) }
  closeOwner(owner) { for (const page of this.ownerPages(owner)) this.close(page) }
  close(page) {
    this.pages.delete(page.id)
    this.window.contentView.removeChildView(page.view)
    page.view.webContents.close()
  }
}
