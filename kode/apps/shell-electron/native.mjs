/** Native window/clipboard/dialog commands. No session state lives here. */
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, nativeImage, screen, shell } from 'electron'

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const { desktopUpdateProgress, desktopUpdateState } = await import(app.isPackaged
  ? pathToFileURL(join(process.resourcesPath, 'desktop-update-contract.mjs')).href
  : '../../integrations/dsh/src/desktop-update-contract.mjs')

const physical = (point, scale) => ({ x: Math.round(point.x * scale), y: Math.round(point.y * scale) })
const monitor = display => ({
  name: display.label ?? null,
  position: physical(display.bounds, display.scaleFactor),
  size: { width: Math.round(display.bounds.width * display.scaleFactor), height: Math.round(display.bounds.height * display.scaleFactor) },
  workArea: { position: physical(display.workArea, display.scaleFactor), size: { width: Math.round(display.workArea.width * display.scaleFactor), height: Math.round(display.workArea.height * display.scaleFactor) } },
  scaleFactor: display.scaleFactor,
})
const imageDraft = image => {
  if (image.isEmpty()) throw new Error('Screen capture unavailable; check screen recording permissions')
  return { pngBase64: image.toPNG().toString('base64'), ...image.getSize() }
}
function finite(value) { if (!Number.isFinite(value)) throw new Error('Invalid window geometry'); return Math.round(value) }
function scale(window) { return screen.getDisplayMatching(window.getBounds()).scaleFactor }
function focus(window) { if (window.isMinimized()) window.restore(); window.show(); window.focus() }
const sideWindows = new Set()
function specops(window, { session, theme, locale }) {
  const url = new URL(session.origin)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.username || url.password || session.token?.length < 32) throw new Error('Invalid SpecOps origin')
  url.hash = new URLSearchParams({ token: session.token, theme, locale }).toString()
  const child = new BrowserWindow({ parent: window, width: 1200, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  sideWindows.add(child)
  child.once('closed', () => sideWindows.delete(child))
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const guard = (event, candidate) => { if (new URL(event.url ?? candidate).origin !== url.origin) event.preventDefault() }
  child.webContents.on('will-navigate', guard); child.webContents.on('will-redirect', guard)
  return child.loadURL(url.href)
}
export function notifySpecops(event, payload) {
  for (const child of sideWindows) {
    const js = event === 'locale-changed' ? `window.postMessage({type:'specops.locale',locale:${JSON.stringify(payload)}}, '*')` :
      (['light', 'dark'].includes(payload) ? `document.documentElement.setAttribute('data-theme',${JSON.stringify(payload)})` : "document.documentElement.removeAttribute('data-theme')")
    void child.webContents.executeJavaScript(js).catch(() => {})
  }
}
export function nativeCommands(window, send, updater, installUpdate) {
  return {
    'window.position': () => physical(window.getBounds(), scale(window)),
    'window.size': () => { const b = window.getBounds(), s = scale(window); return { width: b.width * s, height: b.height * s } },
    'window.scale': () => scale(window),
    'window.setPosition': ({ position }) => {
      // Electron takes DIPs; use the destination display when switching monitors.
      const target = screen.getAllDisplays().find(d => {
        const m = monitor(d)
        return position.x >= m.position.x && position.y >= m.position.y && position.x < m.position.x + m.size.width && position.y < m.position.y + m.size.height
      }) ?? screen.getDisplayMatching(window.getBounds())
      window.setPosition(finite(position.x / target.scaleFactor), finite(position.y / target.scaleFactor))
    },
    'window.setSize': ({ size }) => window.setSize(Math.max(1, finite(size.width / scale(window))), Math.max(1, finite(size.height / scale(window)))),
    'window.setTitle': ({ title }) => window.setTitle(String(title)),
    'window.isMaximized': () => window.isMaximized(),
    'window.isFullscreen': () => window.isFullScreen(),
    'window.setFullscreen': ({ value }) => window.setFullScreen(Boolean(value)),
    'window.maximize': () => window.maximize(),
    'window.unmaximize': () => window.unmaximize(),
    'window.toggleMaximize': () => window.isMaximized() ? window.unmaximize() : window.maximize(),
    'window.minimize': () => window.minimize(),
    'window.close': () => window.close(),
    'window.setDarkBackground': ({ dark }) => window.setBackgroundColor(dark ? '#151517' : '#FFFFFF'),
    'window.setTitleBarOverlay': ({ color, symbolColor, height } = {}) => {
      if (process.platform !== 'win32' || typeof window.setTitleBarOverlay !== 'function') return
      const overlay = {}
      if (typeof color === 'string') overlay.color = color
      if (typeof symbolColor === 'string') overlay.symbolColor = symbolColor
      if (Number.isFinite(height)) overlay.height = Math.max(16, Math.min(64, Math.round(height)))
      if (Object.keys(overlay).length) window.setTitleBarOverlay(overlay)
    },
    'screen.cursor': () => { const point = screen.getCursorScreenPoint(); return physical(point, screen.getDisplayNearestPoint(point).scaleFactor) },
    'screen.current': () => monitor(screen.getDisplayMatching(window.getBounds())),
    'screen.point': ({ x, y }) => {
      const d = screen.getAllDisplays().find(display => {
        const m = monitor(display)
        return x >= m.position.x && x < m.position.x + m.size.width && y >= m.position.y && y < m.position.y + m.size.height
      })
      return d ? monitor(d) : null
    },
    'dialog.open': async ({ options }) => {
      const result = await dialog.showOpenDialog(window, { title: options.title, defaultPath: options.defaultPath, filters: options.filters, properties: [options.directory ? 'openDirectory' : 'openFile', ...(options.multiple ? ['multiSelections'] : [])] })
      return result.canceled ? null : options.multiple ? result.filePaths : result.filePaths[0]
    },
    'dialog.save': async ({ options }) => {
      const result = await dialog.showSaveDialog(window, { title: options.title, defaultPath: options.defaultPath, filters: options.filters })
      return result.canceled ? null : result.filePath
    },
    'shortcut.register': ({ accelerator }) => { if (!globalShortcut.register(accelerator, () => send('shortcut:' + accelerator, null))) throw new Error('Shortcut is already registered') },
    'shortcut.unregister': ({ accelerator }) => globalShortcut.unregister(accelerator),
    'app.getVersion': () => app.getVersion(),
    'app.relaunch': () => { if (updater.ready()) return installUpdate(); app.relaunch(); app.quit() },
    'check_app_update': async args => {
      const result = await updater.check(args)
      const { update, pendingVersion, unavailable } = desktopUpdateState(result)
      return {
        update: update ? { ...update, id: result.update.id, body: result.update.body } : null,
        pendingVersion, unavailable,
      }
    },
    'updates.download': args => updater.download(args, progress => {
      send('updates.progress', { id: args.id, ...desktopUpdateProgress(progress) })
    }),
    'updates.close': updater.close,
    'focus_main_window': () => focus(window),
    'hide_main_window': () => { if (window.isFullScreen()) window.setFullScreen(false); window.hide() },
    'read_clipboard': () => clipboard.readText(),
    'workspace_copy_text': ({ text }) => clipboard.writeText(String(text)),
    'drag_pasteboard_paths': () => [],
    'open_specops_window': args => specops(window, args),
    'capture_window_screenshot': async () => {
      const b = window.getBounds(), s = scale(window)
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: Math.round(b.width * s), height: Math.round(b.height * s) } })
      const source = sources.find(source => source.id === window.getMediaSourceId())
      if (!source) throw new Error('Window capture unavailable')
      return imageDraft(source.thumbnail)
    },
    'capture_interactive_screenshot': async () => {
      const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) } })
      const source = sources.find(source => source.display_id === String(d.id))
      if (!source) throw new Error('Display capture unavailable')
      return imageDraft(source.thumbnail)
    },
    'copy_screenshot_crop': ({ pngBase64, x, y, width, height }) => {
      const image = nativeImage.createFromBuffer(Buffer.from(pngBase64, 'base64'))
      const size = image.getSize()
      if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width < 1 || height < 1 || x + width > size.width || y + height > size.height) throw new Error('Crop outside screenshot')
      clipboard.writeImage(image.crop({ x, y, width, height }))
    },
  }
}
