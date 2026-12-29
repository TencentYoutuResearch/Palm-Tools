import { execFileSync } from 'node:child_process'
import { app, Menu, nativeImage, Notification, screen, shell } from 'electron'
import { loadBotAttachments } from './bot-attachments.mjs'
import { createSessionNotifications } from './session-notifications.mjs'
import { notificationGroup } from './bot-notifications.mjs'
import { islandLayout } from './island-layout.mjs'

const MIN_ISLAND_WIDTH = 96
const DEFAULT_WING_WIDTH = 116
const MIN_WING_WIDTH = 48

/** Native-only DSH integration. Each notice and panel is owned by the exact
 * extension WebContents which created it; browsing pages cannot call it. */
export class Desktop {
  constructor(window, screenLayout) {
    this.window = window
    this.botAttachments = loadBotAttachments(app.isPackaged ? process.resourcesPath : null)
    this.islands = new Map()
    this.notices = createSessionNotifications(Notification, (owner, key) => {
      if (window.isDestroyed() || owner.view.webContents.isDestroyed()) return
      window.show(); window.focus()
      if (owner.visible) owner.view.webContents.focus()
      owner.view.webContents.send('kode-desktop:notification-click', key)
    }, this.botAttachments)
    this.reports = createSessionNotifications(Notification, (owner, _key, data) => {
      if (window.isDestroyed()) return
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
      if (Number.isSafeInteger(data.sessionId)) data.onClick(data.sessionId)
    }, this.botAttachments)
    this.screenLayout = screenLayout
    this.cutouts = new Map()
    this.readGeometry()
    const refresh = () => this.refresh()
    for (const event of ['move', 'resize', 'show', 'hide', 'minimize', 'restore', 'enter-full-screen', 'leave-full-screen']) window.on(event, refresh)
    const dismissOnOwnerFocus = () => this.dismissAllIslands('owner-focus')
    const dismissOnOwnerHide = () => this.dismissAllIslands('owner-hide')
    const dismissOnOwnerBlur = () => {
      setTimeout(() => {
        if (window.isDestroyed() || window.isFocused()) return
        for (const [owner, island] of this.islands) {
          if (!island.child.isDestroyed() && !island.child.isFocused()) {
            this.dismissIsland(owner, 'blur')
          }
        }
      }, 0)
    }
    window.on('focus', dismissOnOwnerFocus)
    window.on('blur', dismissOnOwnerBlur)
    window.on('hide', dismissOnOwnerHide)
    window.on('minimize', dismissOnOwnerHide)
    window.webContents?.on?.('focus', dismissOnOwnerFocus)
    const geometryChanged = () => { this.readGeometry(); refresh() }
    for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) screen.on(event, geometryChanged)
    window.on('closed', () => {
      this.reports.closeOwner(this)
      for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) screen.off(event, geometryChanged)
    })
  }
  readGeometry() {
    if (process.platform !== 'darwin' || !this.screenLayout) return
    try {
      // The existing DSH AppKit helper is shipped with the shell. Retain the
      // last valid cutout through transient full-screen Spaces geometry.
      const rows = JSON.parse(execFileSync(this.screenLayout, [], { encoding: 'utf8', timeout: 1500, stdio: ['ignore','pipe','ignore'] }))
      this.cutouts = new Map(rows.flatMap(row => {
        const cutout = Number.isFinite(row.left) && Number.isFinite(row.right) && row.right > row.left ? row : this.cutouts.get(row.id)
        return cutout ? [[row.id, cutout]] : []
      }))
    } catch { /* Keep previously measured cutouts, if any. */ }
  }
  dictate(owner) {
    if (process.platform !== 'darwin' || !owner.visible || !this.window.isFocused() || !owner.view.webContents.isFocused())
      throw new Error('Focus the conversation input first')
    Menu.sendActionToFirstResponder('startDictation:')
  }
  notificationSettings() {
    if (process.platform !== 'darwin') throw new Error('System notification settings are available on macOS')
    new Notification({ title: 'Kode' })
    return shell.openExternal('x-apple.systempreferences:com.apple.Notifications-Settings.extension')
  }
  botIcon(avatar) {
    if (typeof avatar === 'string' && avatar.length < 2_000_000) {
      try {
        const image = avatar.startsWith('data:image/')
          ? nativeImage.createFromDataURL(avatar)
          : avatar.startsWith('/') && /\.(png|jpe?g|webp)$/i.test(avatar)
            ? nativeImage.createFromPath(avatar)
            : null
        if (image && !image.isEmpty()) return image.resize({ width: 128, height: 128 })
      } catch { /* An invalid avatar still allows a text notification. */ }
    }
  }
  notifyBot(data, onClick) {
    const name = data.bot_name ?? data.botName
    const group = notificationGroup(data)
    const id = data.id || `${group ?? (name ? 'bot:' + name : 'bot')}:${data.sessionId ?? 'main'}`
    return this.reports.notify(this, {
      ...data, id, onClick, bot_name: name, bot_agent_type: data.bot_agent_type ?? data.botAgentType,
    }, () => ({ icon: this.botIcon(data.avatar) }))
  }
  closeBot({ id, group }) {
    this.reports.close(this, { id, group })
    if (id) this.botAttachments?.close({ id: 'report:' + id })
  }
  notify(owner, data, prepare) {
    return this.notices.notify(owner, data, async () => {
      const artwork = await prepare?.()
      if (artwork?.suppressed || artwork?.icon) return artwork
      if (typeof data.avatar === 'string' && data.avatar.startsWith('data:image/')) {
        return { ...artwork, icon: this.botIcon(data.avatar) }
      }
      return artwork
    })
  }
  windowOpen(owner, details) {
    if (process.platform !== 'darwin' || owner.extension !== 'kode.new-ui' || owner.name !== 'dsh' ||
        details.frameName !== 'kode-token-island' || details.url !== 'about:blank') return null
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        type: 'panel', enableLargerThanScreen: true, width: MIN_ISLAND_WIDTH, height: 28, show: false, frame: false,
        transparent: true, roundedCorners: false, resizable: false, minimizable: false, maximizable: false,
        fullscreenable: false, skipTaskbar: true, hasShadow: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: undefined },
      },
    }
  }
  childCreated(owner, child, details) {
    if (details.frameName !== 'kode-token-island') { child.close(); return }
    this.islands.get(owner)?.child.close()
    const record = { child, width: MIN_ISLAND_WIDTH, height: 28, wing: DEFAULT_WING_WIDTH, hudHeight: 0 }
    this.islands.set(owner, record)
    child.setAlwaysOnTop(true, 'pop-up-menu')
    child.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    child.webContents.on('will-navigate', event => event.preventDefault())
    // will-navigate misses programmatic loads. Never reuse a navigated portal.
    const checkNavigation = (event, url, _sameDocument, mainFrame) => {
      if ((event.isMainFrame ?? mainFrame) === false || (event.url ?? url) === 'about:blank') return
      if (this.islands.get(owner) !== record) return
      this.islands.delete(owner)
      child.destroy()
      this.dismissIsland(owner, 'navigation')
    }
    child.webContents.on('did-start-navigation', checkNavigation)
    child.webContents.on('did-navigate', (event, url) => checkNavigation(event, url))
    const onChildBlur = () => this.dismissIsland(owner, 'blur')
    const onOwnerWebContentsFocus = () => this.dismissIsland(owner, 'owner-focus')
    child.on('blur', onChildBlur)
    owner.view?.webContents?.on?.('focus', onOwnerWebContentsFocus)
    child.once('closed', () => {
      owner.view?.webContents?.off?.('focus', onOwnerWebContentsFocus)
      if (this.islands.get(owner) === record) this.islands.delete(owner)
    })
    // AppKit may resize or move a panel during Space transitions. Reassert
    // requested native bounds without treating those events as expansion.
    const correctBounds = () => this.refresh()
    for (const event of ['move', 'resize', 'show']) child.on(event, correctBounds)
    child.webContents.on('did-finish-load', () => { record.layout = undefined; this.refresh() })
    this.refresh()
  }
  dismissIsland(owner, reason = 'blur') {
    if (!owner || owner.view?.webContents?.isDestroyed?.()) return
    owner.view.webContents.send('kode-desktop:island-dismiss', { reason })
  }
  dismissAllIslands(reason = 'blur') {
    for (const owner of this.islands.keys()) this.dismissIsland(owner, reason)
  }
  resizeIsland(owner, size) {
    const island = this.islands.get(owner)
    if (!island || !Number.isFinite(size?.width) || !Number.isFinite(size?.height)) return
    island.width = Math.max(MIN_ISLAND_WIDTH, Math.min(760, Math.round(size.width)))
    island.height = Math.max(28, Math.min(900, Math.round(size.height)))
    if (Number.isFinite(size.wing)) island.wing = Math.max(MIN_WING_WIDTH, Math.min(280, Math.round(size.wing)))
    island.hudHeight = Number.isFinite(size.hudHeight) ? Math.max(0, Math.min(900, Math.ceil(size.hudHeight))) : 0
    this.refresh()
  }
  refresh() {
    if (this.window.isDestroyed()) return
    for (const [owner, island] of this.islands) {
      const { child } = island
      if (child.isDestroyed() || island.positioning) continue
      if (!owner.visible || !this.window.isVisible() || this.window.isMinimized()) { child.hide(); continue }
      island.positioning = true
      try {
        const display = screen.getDisplayMatching(this.window.getBounds())
        const { rect, camera, gap, wing, menuHeight, cameraCenter } = islandLayout(display, this.cutouts.get(display.id), island)
        const previous = child.getBounds()
        if (Object.keys(rect).some(key => previous[key] !== rect[key])) child.setBounds(rect)
        const layout = JSON.stringify([camera, gap, wing, menuHeight, cameraCenter])
        if (island.layout !== layout && !child.webContents.isLoadingMainFrame()) {
          island.layout = layout
          void child.webContents.executeJavaScript(`{
            const root = document.documentElement;
            root.dataset.kodeMenuCamera = '${camera}';
            root.style.setProperty('--kode-camera-gap', '${gap}px');
            root.style.setProperty('--kode-camera-center', '${cameraCenter}px');
            root.style.setProperty('--kode-wing-width', '${wing}px');
            root.style.setProperty('--kode-menu-height', '${menuHeight}px');
          }`).catch(() => { if (island.layout === layout) island.layout = undefined })
        }
        if (!child.isVisible()) child.showInactive()
      } finally { island.positioning = false }
    }
  }
  hideOwner(owner) { this.islands.get(owner)?.child.hide() }
  closeOwner(owner) {
    this.islands.get(owner)?.child.close()
    this.islands.delete(owner)
    this.notices.closeOwner(owner)
  }
}
