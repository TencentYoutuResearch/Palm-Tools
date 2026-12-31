import { guardSubframeNavigation } from './web-policy.mjs'
import { app, autoUpdater, BrowserWindow, dialog, globalShortcut, ipcMain, nativeTheme, net, Notification, protocol, session, shell } from 'electron'
import { existsSync } from 'node:fs'
import { createUpdater } from './updates.mjs'
import { resolve, join, dirname, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EngineClient } from './engine-client.mjs'
import { daemonEnvironment } from './daemon-env.mjs'
import { Views } from './views.mjs'
import { SidebarBrowser } from './browser.mjs'
import { Desktop } from './native-desktop.mjs'
import { capturePalm } from './palm-capture.mjs'
import { workspaceFileAction } from './workspace-file.mjs'
import { nativeCommands, notifySpecops } from './native.mjs'
import { createBotNotifications, keyedAvatar, localAvatar, notificationGroup, rasterizeBotIcon } from './bot-notifications.mjs'
import { sessionArtwork } from './session-notifications.mjs'
import { windowsTitleBarOverlayForColor, windowsTitleBarOverlayForTheme } from './titlebar-overlay.mjs'

const shellDir = dirname(fileURLToPath(import.meta.url))
const root = resolve(shellDir, '../..')
const paths = {
  shell: shellDir,
  gui: process.env.KODE_GUI_DIST ?? (app.isPackaged ? join(process.resourcesPath, 'gui') : join(root, 'apps/gui/dist')),
  engine: process.env.KODE_ENGINE_BIN ?? (app.isPackaged ? join(process.resourcesPath, process.platform === 'win32' ? 'bin/kode.exe' : 'bin/kode') : join(root, process.platform === 'win32' ? 'target/debug/kode.exe' : 'target/debug/kode')),
  embed: app.isPackaged ? join(process.resourcesPath, 'embed.js') : join(root, 'deploy/embed.js'),
  screenLayout: app.isPackaged ? join(process.resourcesPath, 'bin/screen-layout') : join(root, 'integrations/dsh/assets/desktop/screen-layout'),
  resources: app.isPackaged ? process.resourcesPath : join(root, 'deploy'),
}
protocol.registerSchemesAsPrivileged([{ scheme: 'kode-app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
let window, engine, views, quitting = false
async function shutdown(finish) {
  if (quitting) return
  quitting = true
  // Persist renderer and daemon state before the updater closes the window.
  send('app-quitting', null)
  views?.destroy()
  globalShortcut.unregisterAll()
  try { await engine?.stop() }
  finally { finish() }
}

if (process.env.KODE_ELECTRON_USER_DATA) app.setPath('userData', process.env.KODE_ELECTRON_USER_DATA)
if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId('com.tencent.kode.electron')
const walkthrough = !app.isPackaged && process.env.KODE_ELECTRON_SMOKE === '1' &&
  process.env.KODE_ELECTRON_WALKTHROUGH === '1' && Boolean(process.env.KODE_ELECTRON_USER_DATA)
if (walkthrough) {
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
  app.commandLine.appendSwitch('remote-debugging-port', '0')
  app.commandLine.appendSwitch('proxy-server', 'http://127.0.0.1:9')
}
const allowMultiple = process.env.KODE_DISABLE_SINGLE_INSTANCE === '1'
if (!allowMultiple && !app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { if (window && !window.isDestroyed()) { window.show(); window.focus() } })
  app.on('activate', () => { if (window && !window.isDestroyed()) { window.show(); window.focus() } })
  app.on('before-quit', event => {
    if (quitting) return
    event.preventDefault()
    void shutdown(() => app.quit())
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  void app.whenReady().then(start).catch(async error => {
    console.error('Kode desktop startup:', error.message)
    if (process.env.KODE_ELECTRON_SMOKE_DSH === '1') {
      try {
        const lines = await engine?.invoke('extension_logs', { id: 'kode.new-ui' })
        for (const line of lines?.slice(-30) ?? []) console.error(String(line).replace(/([?&](?:token|key)=)[^&\s]+/gi, '$1[redacted]'))
      } catch {}
    }
    if (process.env.KODE_ELECTRON_SMOKE !== '1') dialog.showErrorBox('Kode could not start', error.message)
    views?.destroy()
    await engine?.stop()
    app.exit(1)
  })
}
function send(event, payload) {
  if (window && !window.isDestroyed()) window.webContents.send('kode:event', event, payload)
}
function trustedGui(event) {
  return window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame === event.sender.mainFrame && event.senderFrame.url.startsWith('kode-app://gui/')
}
const dshUpdateActions = new Set(['app-update-state', 'app-update-check', 'app-update-beta-on', 'app-update-beta-off', 'app-update-install', 'app-update-restart'])
const viewActions = new Set(['switch-view', 'open-session', 'leave', 'panels', 'panel-show', 'panel-hide', 'badge', 'notify', 'close', 'open-account', 'bots-changed', 'view-diag', 'reconnect-local-dsh', 'hide-window', 'interface-preferences-changed', 'caption-color', ...dshUpdateActions])
async function start() {
  protocol.handle('kode-app', async request => {
    const url = new URL(request.url)
    if (url.hostname !== 'gui' || request.method !== 'GET') return new Response('Not found', { status: 404 })
    let path
    try { path = resolve(paths.gui, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)) }
    catch { return new Response('Invalid path', { status: 400 }) }
    if (!path.startsWith(resolve(paths.gui) + sep)) return new Response('Forbidden', { status: 403 })
    const response = await net.fetch(pathToFileURL(path).href)
    if (!path.endsWith('.html')) return response
    const headers = new Headers(response.headers)
    headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'")
    return new Response(response.body, { status: response.status, headers })
  })
  const guiReady = Promise.withResolvers()
  let desktop
  const renderAvatar = async message => {
    const host = await guiReady.promise
    const avatar = await keyedAvatar(message,
      avatar => engine.invoke('resolve_bot_notification_avatar', { avatar }),
      (source, fallback) => rasterizeBotIcon(window.webContents, source, fallback)).catch(error => {
      console.warn('Could not resolve notification artwork:', error.message)
      return null
    })
    return { icon: host.botIcon(avatar), attachments: host.botAttachments }
  }
  const botNotices = createBotNotifications(
    options => Notification.isSupported() ? new Notification(options) : null,
    route => {
      if (!window || window.isDestroyed()) return
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
      send('bot-notification-clicked', route)
    },
    renderAvatar,
    target => {
      desktop?.closeBot(target)
      desktop?.botAttachments?.close(target)
    },
  )
  engine = new EngineClient((event, payload) => {
    if (event === 'extension-backend-exited') views?.backendExited(payload)
    if (event === 'extension-views-close') views?.closeExtension(payload)
    if (event === 'locale-changed' || event === 'theme-changed') notifySpecops(event, payload)
    if (event === 'extension-ui') {
      void botNotices.show(payload).catch(error => console.warn('Could not show partner notification:', error.message))
    }
    send(event, payload)
  }, (id, bytes) => {
    if (window && !window.isDestroyed()) window.webContents.send('kode:channel', id, bytes)
  }, error => {
    send('engine-disconnected', error)
    console.error(error)
    if (!quitting) dialog.showErrorBox('Kode engine disconnected', 'The desktop connection ended. Quit and reopen Kode before continuing.')
  })
  const engineReady = engine.start(paths.engine, { ...daemonEnvironment(process.env), KODE_ENGINE_RESOURCES: paths.resources,
    KODE_ENGINE_LOG_DIR: process.env.KODE_ENGINE_LOG_DIR ?? join(app.getPath('logs'), 'engine'),
    ...(app.isPackaged ? { KODE_SPECOPS_BIN: join(process.resourcesPath, process.platform === 'win32' ? 'bin/specops.exe' : 'bin/specops') } : { KODE_SPECOPS_BIN: process.env.KODE_SPECOPS_BIN ?? join(root, 'target/electron-sidecars', process.platform === 'win32' ? 'specops.exe' : 'specops') }),
  })
  // Listen for startup errors immediately, including during the Windows
  // updater import. The renderer can load while the daemon handshakes.
  await Promise.all([engineReady, loadGui(engineReady, guiReady, renderAvatar, botNotices, host => { desktop = host })])
}

function mainWindowOptions({
  platform = process.platform,
  dark = nativeTheme.shouldUseDarkColors,
  preload = join(paths.shell, 'preload.cjs'),
} = {}) {
  return {
    backgroundColor: dark ? '#151517' : '#FFFFFF',
    width: 1280, height: 820, minWidth: 700, minHeight: 420, show: false,
    title: 'Kode', titleBarStyle: platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(platform === 'darwin' ? { trafficLightPosition: { x: 20, y: 20 } } : {}),
    ...(platform === 'win32' ? { titleBarOverlay: windowsTitleBarOverlayForTheme(dark) } : {}),
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
  }
}

async function loadGui(engineReady, guiReady, renderAvatar, botNotices, registerDesktop) {
  window = new BrowserWindow(mainWindowOptions())
  const desktop = new Desktop(window, paths.screenLayout)
  registerDesktop(desktop)
  const browser = new SidebarBrowser(window)
  views = new Views(window, engine, paths, desktop, browser)
  // macOS keeps Squirrel.Mac + electron-mac-*.json; the Windows NSIS installer
  // uses electron-updater's generic provider for the electron-win-x64.yml feed.
  const nsisUpdater = process.platform === 'win32' ? (await import('electron-updater')).default.autoUpdater : null
  if (nsisUpdater) {
    nsisUpdater.disableWebInstaller = true
    nsisUpdater.autoInstallOnAppQuit = false
  }
  const updater = createUpdater({
    platform: process.platform, arch: process.arch, version: app.getVersion(),
    packaged: app.isPackaged,
    signed: existsSync(join(process.resourcesPath, 'signed-updates')) ||
      Boolean(nsisUpdater && existsSync(join(process.resourcesPath, 'nsis-updates'))),
    native: nsisUpdater ?? autoUpdater, openExternal: url => shell.openExternal(url), fetchRelease: (url, options) => net.fetch(url, options),
  })
  const native = nativeCommands(window, send, updater, () => shutdown(() => updater.install()))
  const contents = window.webContents
  if (process.env.KODE_ELECTRON_SMOKE === '1') contents.on('console-message', (_event, details) => { if (details?.level === 'error') console.error('renderer:', details.message) })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  guardSubframeNavigation(contents)
  contents.on('will-navigate', event => event.preventDefault())
  window.on('resize', () => send('window-resized', { width: window.getBounds().width, height: window.getBounds().height }))
  window.on('focus', () => send('window-focused', true))
  window.on('blur', () => send('window-focused', false))
  if (process.platform === 'darwin') window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide() } })
  const permissions = session.fromPartition('persist:kode-extensions')
  const dshOwns = (wc, origin) => [...views.items.values()].some(record => record.view.webContents === wc &&
    record.visible && record.extension === 'kode.new-ui' && record.name === 'dsh' && record.origin === new URL(origin).origin)
  const permissionAllowed = (wc, permission, origin) => {
    if (!dshOwns(wc, origin)) return false
    if (permission === 'clipboard-sanitized-write') return true
    // Clipboard read and microphone are available only in the active
    // conversation, not to hidden extension pages or browser tabs.
    return ['media', 'clipboard-read'].includes(permission) && window.isFocused() && wc.isFocused()
  }
  permissions.setPermissionCheckHandler((wc, permission, origin) => {
    try { return permissionAllowed(wc, permission, origin) }
    catch { return false }
  })
  permissions.setPermissionRequestHandler((wc, permission, callback, details) => {
    try { callback(permissionAllowed(wc, permission, details.requestingUrl || wc.getURL())) }
    catch { callback(false) }
  })
  ipcMain.handle('kode:invoke', async (event, command, args = {}) => {
    if (quitting) return null
    if (!trustedGui(event) || typeof command !== 'string' || !/^[a-zA-Z0-9_.]+$/.test(command) || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Untrusted desktop RPC')
    if (Object.hasOwn(native, command)) return native[command](args)
    await engineReady
    if (quitting || !trustedGui(event)) return null
    switch (command) {
      case 'walkthrough_focus_shell': {
        if (!walkthrough) throw new Error('Unsupported desktop RPC')
        event.sender.focus()
        return null
      }
      case 'walkthrough_view_snapshot': {
        if (!walkthrough) throw new Error('Unsupported desktop RPC')
        const dsh = views.get('kode.new-ui', 'dsh')
        return {
          dsh: dsh ? { visible: dsh.view.getVisible(), bounds: dsh.view.getBounds() } : null,
          sidebar: dsh ? browser.ownerPages(dsh).map(page => ({ id: page.id, visible: page.view.getVisible() })) : [],
        }
      }
      case 'take_bot_notification_clicks': return botNotices.takeClicks()
      case 'extension_view_show':
      case 'extension_view_show_in': return views.show(args)
      case 'extension_view_hide': return views.hide(args.extension, args.view)
      case 'extension_view_post': return views.post(args)
      case 'extension_view_eval': return views.eval(args)
      case 'bot_notification_svg': return typeof args.path === 'string' && /\.svg$/i.test(args.path) ? localAvatar(args.path) : null
      case 'bot_notification': return desktop.notifyBot(args, id => send('bot-notification-click', id))
      case 'close_bot_notification': return botNotices.close({
        id: typeof args.id === 'string' ? args.id : undefined,
        group: notificationGroup(args),
      })
      case 'palm_capture': return capturePalm(window, engine, args)
      default: return engine.invoke(command, args)
    }
  })
  const own = event => { const owner = views.owner(event); if (!owner) throw new Error('Owned extension view required'); return owner }
  ipcMain.handle('kode:view-request', async (event, action, params = {}) => {
    const owner = own(event)
    if (!viewActions.has(action) || !params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Unsupported view request')
    if (action === 'interface-preferences-changed') {
      if (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh') throw new Error('DSH view required')
      // The DSH renderer already applies these preferences to its popup.
      return
    }
    if (action === 'caption-color') {
      if (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh') throw new Error('DSH view required')
      if (process.platform === 'win32') {
        const overlay = windowsTitleBarOverlayForColor(params.color)
        if (overlay) try { window.setTitleBarOverlay(overlay) } catch {}
      }
      return
    }
    // Update controls belong to the DSH account view, not to panels or other extensions.
    if (dshUpdateActions.has(action) && (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh'))
      throw new Error('DSH view required')
    if (action === 'hide-window') { window.hide(); return }
    if (action === 'view-diag') return views.diagnose(owner, params)
    if (action === 'reconnect-local-dsh') {
      if (owner.extension !== 'kode.new-ui') throw new Error('DSH view required')
      // The backend may come back on another port; the view keeps its origin.
      await views.reconnect(owner)
      return
    }
    send('extension-view-action', { extension: owner.extension, view: owner.name, action, params })
  })
  ipcMain.handle('kode-desktop:pick-directory', async event => {
    const owner = own(event)
    if (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh' || !owner.visible || owner.blocked ||
        !window.isFocused() || event.senderFrame !== event.sender.mainFrame) return null
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  ipcMain.handle('kode-desktop:workspace-file', (event, action, file) =>
    workspaceFileAction(own(event), event.senderFrame?.url, window, action, file))
  ipcMain.handle('kode-desktop:dictate', event => desktop.dictate(own(event)))
  ipcMain.handle('kode-desktop:notification-settings', event => { own(event); return desktop.notificationSettings() })
  ipcMain.handle('kode-desktop:notification', async (event, data) => {
    const owner = own(event)
    if (!data?.close && data?.host === 'local' && data?.kind === 'bot-notice' &&
        owner.extension === 'kode.new-ui' && owner.name === 'dsh' && Notification.isSupported()) {
      return { status: 'suppressed' }
    }
    const prepare = process.platform === 'darwin' && owner.extension === 'kode.new-ui'
      ? () => sessionArtwork(data, engine, renderAvatar) : undefined
    return desktop.notify(owner, data, prepare)
  })
  ipcMain.on('kode-desktop:island-size', (event, size) => { try { desktop.resizeIsland(own(event), size) } catch {} })
  ipcMain.handle('kode-browser:request', (event, action, data) => browser.command(own(event), action, data))
  await window.loadURL('kode-app://gui/')
  const style = '[data-tauri-drag-region] { -webkit-app-region: drag; } button, a, input, textarea, select, [role=button], .no-drag { -webkit-app-region: no-drag; }'
  await Promise.all([engineReady, contents.insertCSS(style)])
  if (quitting || window.isDestroyed()) return
  guiReady.resolve(desktop)
  if (walkthrough) {
    // Keep the test window out of the foreground. EOF requests normal shutdown.
    window.showInactive()
    process.stdin.resume()
    process.stdin.once('end', () => app.quit())
  } else if (process.env.KODE_ELECTRON_SMOKE !== '1') window.show()
  else {
    await smoke(contents, browser, desktop)
    app.quit()
  }
}

async function smoke(contents, browser, desktop) {
  // No real user workspace; the launcher always supplies a disposable profile.
  const cwd = process.env.KODE_ELECTRON_SMOKE_CWD
  if (!cwd) throw new Error('Smoke requires an isolated test workspace')
  await new Promise(resolve => setTimeout(resolve, 1500))
  const shellCommand = process.platform === 'win32'
    // portable-pty creates ConPTY with INHERIT_CURSOR, so it emits a DSR
    // (\x1b[6n) and waits for a cursor position report before accepting input.
    // A raw engine smoke has no terminal emulator to answer that handshake.
    ? '\x1b[1;1Rif not defined NO_COLOR if not defined CI if not defined CLAUDE_CODE_CHILD_SESSION echo KODE_TERM=%TERM% KODE_CT=%COLORTERM% KODE_ENV_OK\r\n'
    : "printf 'KODE_TERM=%s KODE_CT=%s KODE_NC=[%s] KODE_CI=[%s] KODE_CHILD=[%s]\\n' \"$TERM\" \"$COLORTERM\" \"${NO_COLOR-}\" \"${CI-}\" \"${CLAUDE_CODE_CHILD_SESSION-}\"\n"
  const expectedTerminal = 'KODE_TERM=xterm-256color KODE_CT=truecolor'
  const expectedClean = process.platform === 'win32' ? 'KODE_ENV_OK' : 'KODE_NC=[] KODE_CI=[] KODE_CHILD=[]'
  const result = await contents.executeJavaScript(`(async () => {
    const native = window.kodeShell
    const backends = (await native.invoke('list_backends')).length
    const id = await native.invoke('spawn_shell', { cwd: ${JSON.stringify(cwd)}, cols: 80, rows: 24, endpointId: null, termTheme: 'dark' })
    let output = ''
    const stop = native.onChannel(65530, bytes => { output += new TextDecoder().decode(bytes) })
    try {
      await native.invoke('subscribe_shell_bytes', {id, endpointId: null, onBytes: 65530})
      await native.invoke('write_shell', {id, endpointId: null, bytes: [...new TextEncoder().encode(${JSON.stringify(shellCommand)})]})
      const until = Date.now() + 5000
      while (!(output.includes(${JSON.stringify(expectedTerminal)}) && output.includes(${JSON.stringify(expectedClean)})) && Date.now() < until) await new Promise(r => setTimeout(r, 20))
      return { host: Boolean(native), backends, root: Boolean(document.querySelector('#app')?.children.length), pty: output.includes(${JSON.stringify(expectedTerminal)}) && output.includes(${JSON.stringify(expectedClean)}), ptyOutput: output.slice(-400) }
    } finally { stop(); await native.invoke('kill_shell', {id, endpointId: null}) }
  })()`)
  if (!result.host || !result.root || !result.pty || !Number.isInteger(result.backends)) throw new Error('Electron renderer failed smoke test: ' + JSON.stringify(result))
  const fixture = process.env.KODE_ELECTRON_SMOKE_FIXTURE
  if (fixture) {
    await engine.invoke('extension_install', { path: fixture, link: true })
    await views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 700 } })
    const dsh = views.get('kode.new-ui', 'dsh')
    await views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 700 }, restack: true })
    if (views.get('kode.new-ui', 'dsh') !== dsh) throw new Error('Restack replaced the DSH renderer')
    await dsh.view.webContents.executeJavaScript(`window.kodeHost.request('view-diag', {
      event: 'js-error', message: 'TypeError: fixture-secret\\n at render (fixture.js:48:10)',
    })`)
    const data = await dsh.view.webContents.executeJavaScript(`({ host: !!window.kodeHost?.request, desktop: !!window.kodeDesktop?.browser, embedded: document.documentElement.dataset.kodeEmbed, privileged: !!window.kodeShell })`)
    if (!data.host || !data.desktop || data.embedded !== '1' || data.privileged) throw new Error('Extension preload boundary failed: ' + JSON.stringify(data))
    await dsh.view.webContents.executeJavaScript("window.kodeHost.request('interface-preferences-changed', {tokenIsland:true,tokenPeriod:'today'})")
    // Exercise the real Promise bridge from the extension renderer, and a
    // Chromium page sandbox with no Kode desktop API.
    const nativePage = process.env.KODE_ELECTRON_SMOKE_BROWSER_URL
    await dsh.view.webContents.executeJavaScript(`window.kodeDesktop.browser.request('create', {id:'smoke',url:${JSON.stringify(nativePage)}})`)
    await dsh.view.webContents.executeJavaScript(`window.kodeDesktop.browser.request('bounds', {id:'smoke',rect:{x:400,y:100,width:380,height:500}})`)
    const page = browser.pages.get('smoke')
    if (!page) throw new Error('Browser native view was not created')
    const deadline = Date.now() + 5000
    while (page.view.webContents.isLoading() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    const pageResult = await page.view.webContents.executeJavaScript(`({text:document.querySelector('#smoke')?.textContent,privileged:!!window.kodeDesktop||!!window.kodeShell})`)
    if (pageResult.text !== '/browser' || pageResult.privileged) throw new Error('Browser isolation check failed: ' + JSON.stringify(pageResult))
    await views.show({ extension: 'kode.new-ui', view: 'panel', hostExtension: 'kode.new-ui', hostView: 'dsh', rect: {x:10,y:100,width:300,height:400}, restack: true })
    if (!(await views.get('kode.new-ui','panel').view.webContents.executeJavaScript("document.querySelector('#smoke')?.textContent === '/panel'"))) throw new Error('Extension panel failed to load')
    if (process.platform === 'darwin') {
      // The normal smoke is hidden; the native island only positions on-screen.
      window.showInactive()
      const popup = await dsh.view.webContents.executeJavaScript(`(() => {
        const panel = window.open('about:blank', 'kode-token-island', 'popup,width=250,height=28')
        if (!panel) return false
        panel.document.title = 'Kode token smoke'
        window.kodeDesktop.resizeIsland({width:420,height:28,wing:110})
        return true
      })()`, true)
      await new Promise(resolve => setTimeout(resolve, 100))
      const island = desktop.islands.get(dsh)?.child
      if (!popup || !island || island.isDestroyed()) throw new Error('Native token island did not open')
      const railHeight = () => island.webContents.executeJavaScript("parseInt(document.documentElement.style.getPropertyValue('--kode-menu-height'), 10)")
      const before = await railHeight()
      await dsh.view.webContents.executeJavaScript('window.kodeDesktop.resizeIsland({width:640,height:820,wing:116})')
      await new Promise(resolve => setTimeout(resolve, 100))
      const expanded = await railHeight()
      if (!(before >= 22 && before <= 40 && expanded === before && island.getBounds().height > 40))
        throw new Error('Native island rail expanded with panel: ' + JSON.stringify({ before, expanded, bounds: island.getBounds() }))
      await dsh.view.webContents.executeJavaScript('window.kodeDesktop.resizeIsland({width:420,height:28,wing:116})')
      await new Promise(resolve => setTimeout(resolve, 100))
      if (island.getBounds().height > 40 || await railHeight() !== before) throw new Error('Native island did not collapse')
      result.island = true
      window.hide()
    }
    views.closeExtension('kode.new-ui')
    result.extension = true; result.browser = true; result.panel = true
  } else if (process.env.KODE_ELECTRON_SMOKE_DSH === '1') {
    const deadline = Date.now() + 15000
    while (!(await engine.invoke('extension_list')).some(item => item.id === 'kode.new-ui') && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 250))
    await views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 1080, height: 740 } })
    const dsh = views.get('kode.new-ui', 'dsh').view.webContents
    const loaded = await dsh.executeJavaScript("!!window.kodeDesktop && !!window.kodeHost && document.documentElement.dataset.kodeEmbed === '1'")
    if (!loaded) throw new Error('DSH did not load its native bridges')
    result.dsh = true
  }
  console.log('KODE_ELECTRON_SMOKE_OK', JSON.stringify(result))
}
