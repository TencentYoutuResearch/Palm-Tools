/** Run `node test/startup-smoke.mjs` after building apps/gui.
 * Real Electron, GUI, preloads and native views. The engine is a local IPC
 * fixture. No daemon, listening socket or installed DSH is required.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const script = fileURLToPath(import.meta.url)
const shell = dirname(dirname(script))
const gui = resolve(shell, '../gui/dist')
const electron = createRequire(import.meta.url)('electron')

if (!process.versions.electron) {
  assert.ok(existsSync(join(gui, 'index.html')), 'Build apps/gui before running the startup smoke test')
  const dir = mkdtempSync(join(tmpdir(), 'kode-startup-smoke-'))
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(KODE|DSH|ELECTRON|NODE_OPTIONS)/i.test(key)))
  try {
    for (const scenario of ['first-tui', 'saved-tui', 'first-view', 'saved-view', 'retry-view', 'disabled-view']) {
      const home = join(dir, scenario.endsWith('tui') ? 'terminal' : 'view')
      const profile = join(home, 'profile')
      mkdirSync(profile, { recursive: true })
      const env = {
        ...clean, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, DSH_HOME: join(home, 'dsh'),
        XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, KODE_STARTUP_SMOKE: scenario,
        KODE_GUI_STATE_PATH: join(home, 'state.json'), KODE_ELECTRON_USER_DATA: profile,
        KODE_WORKBENCH_CONNECTION: join(home, 'workbench.json'),
      }
      const child = spawnSync(electron, ['--disable-background-networking', '--user-data-dir=' + profile, script],
        { cwd: home, env, timeout: 30_000, killSignal: 'SIGKILL', encoding: 'utf8' })
      if (child.error) throw child.error
      assert.equal(child.status, 0, scenario + '\n' + child.stdout + child.stderr)
      assert.ok(child.stdout.includes('KODE_STARTUP_OK ' + scenario), child.stdout + child.stderr)
      process.stdout.write(child.stdout)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
} else {
  const { app, protocol } = electron
  assert.ok(process.env.KODE_STARTUP_SMOKE, 'Use the Node launcher to create an isolated profile')
  app.setPath('userData', process.env.KODE_ELECTRON_USER_DATA)
  app.dock?.hide()
  protocol.registerSchemesAsPrivileged([{ scheme: 'kode-app', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
  app.whenReady().then(exercise).then(() => {
    console.log('KODE_STARTUP_OK', process.env.KODE_STARTUP_SMOKE)
    app.exit(0)
  }).catch(error => { console.error(error); app.exit(1) })
}

// Install before the first GUI module executes so a one-frame TUI flash is
// visible to the test even if it disappears before loadURL resolves.
function observeStartup() {
  window.seen = { setup: false, root: false, chooser: false, tui: false, errors: [] }
  const seen = window.seen
  addEventListener('error', event => seen.errors.push(event.message))
  addEventListener('unhandledrejection', event => seen.errors.push(String(event.reason)))
  new MutationObserver(() => {
    seen.setup ||= !!document.querySelector('.setup')
    seen.root ||= !!document.querySelector('.root')
    seen.chooser ||= !!document.querySelector('#backend-select')
    seen.tui ||= !!document.querySelector('.root:not(.ext-immersive) > .rail')
  }).observe(document, { attributes: true, childList: true, subtree: true })
}

async function exercise() {
  const { BrowserWindow, ipcMain, net, protocol, session } = electron
  const { Views } = await import('../views.mjs')
  const scenario = process.env.KODE_STARTUP_SMOKE
  const state = process.env.KODE_GUI_STATE_PATH
  const readMode = () => existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')).session_view : 'choose'
  const first = scenario.startsWith('first')
  const mode = scenario.endsWith('tui') ? 'tui' : 'view'
  assert.equal(readMode(), first ? 'choose' : mode)

  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, respond) => respond({ cancel: true }))
  protocol.handle('kode-app', request => {
    const path = new URL(request.url).pathname
    if (path === '/') {
      const html = readFileSync(join(gui, 'index.html'), 'utf8')
      return new Response(html.replace('<head>', '<head><script>(' + observeStartup + ')()</script>'),
        { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    const file = resolve(gui, '.' + decodeURIComponent(path))
    assert.ok(file.startsWith(gui + sep))
    return net.fetch(pathToFileURL(file).href)
  })
  const window = new BrowserWindow({ show: false, width: 1200, height: 800,
    webPreferences: { preload: join(shell, 'preload.cjs'), contextIsolation: true, sandbox: true } })
  const wc = window.webContents
  const run = source => wc.executeJavaScript(source)
  const calls = []
  const diagnostics = []
  const until = async (label, check) => {
    const deadline = Date.now() + 10_000
    while (!await check()) {
      if (Date.now() > deadline) assert.fail(JSON.stringify({ label, calls: [...new Set(calls)], diagnostics: diagnostics.slice(-15),
        page: await run('({seen, text:document.body.innerText.slice(0, 600)})') }))
      await delay(20)
    }
  }

  // Hold discovery, installation and page navigation independently.
  const registry = Promise.withResolvers(), host = Promise.withResolvers(), page = Promise.withResolvers()
  const id = 'kode.new-ui', message = '正在替换 Kode 会话插件，优先使用本地缓存', url = 'http://127.0.0.1:61823/'
  const extension = { id, enabled: scenario !== 'disabled-view', compatible: true, dir: process.env.HOME, manifest: {
    name: 'DSH', version: 'test', contributes: { sessionViews: [{ id: 'dsh', runtime: 'dsh', title: 'DSH', backends: [] }] },
  } }
  const partition = session.fromPartition('persist:kode-extensions')
  let navigating = false, running = false, managerOpened = 0
  let shared = []
  const openedBots = []
  const installed = () => [{ ...extension, running: running ? { url, pid: process.pid } : null }]
  let failRegistry = scenario === 'first-tui'
  let failSave = scenario === 'first-tui'
  let failStart = scenario === 'retry-view'
  partition.protocol.handle('http', async request => {
    // The view addresses DSH through its stable origin, never the backend port.
    const requested = new URL(request.url)
    if (requested.hostname !== '127.0.0.1' || requested.port === new URL(url).port || requested.pathname !== '/')
      return new Response(null, { status: 404 })
    navigating = true
    await page.promise
    return new Response('<main id="fixture">DSH</main>', { headers: { 'content-type': 'text/html' } })
  })
  const engine = { invoke: async command => {
    if (command === 'extension_list') return installed()
    assert.equal(command, 'extension_resolve_view')
    await host.promise
    return { url, contribution: {} }
  } }
  const overlays = { refresh() {}, restack() {}, hideOwner() {}, closeOwner() {} }
  const views = new Views(window, engine, { shell, embed: resolve(shell, '../../deploy/embed.js') }, overlays, overlays)
  views.extensionProxy = Promise.resolve() // Do not query the machine's proxy configuration.
  const dsh = () => views.get(id, 'dsh')
  ipcMain.handle('kode:invoke', async (_event, command, args) => {
    calls.push(command)
    switch (command) {
      case 'diag_log': diagnostics.push(...args.lines); return
      case 'get_startup_mode': return readMode()
      case 'set_session_view':
        if (failSave) {
          failSave = false
          throw new Error('fixture write failed')
        }
        return writeFileSync(state, JSON.stringify({ session_view: args.mode }))
      case 'get_persisted_tabs':
        if (scenario === 'saved-view') await page.promise
        return scenario === 'saved-tui'
          ? [{ backend_key: 'dsh', session_id: 'offline', dsh_session_id: 'offline', transport_kind: 'runtime' }]
          : []
      case 'get_locale': return 'zh-CN'
      case 'get_theme': return 'dark'
      case 'get_home_dir': return process.env.HOME
      case 'list_bots': return { bots: scenario === 'saved-tui'
        ? [{ id: 'helper', name: 'Helper', backend_key: 'codex', main_session: { runtime: 'dsh', session_id: 'main-dsh' } }] : [] }
      case 'take_bot_notification_clicks':
        return scenario === 'saved-tui' && calls.filter(c => c === command).length === 1
          ? [{ bot: 'helper', session_id: 'stale', notification_id: 'queued' }] : []
      case 'list_avatar_library': return { running: [], awaiting: [], idle: [], error: [], gallery: [] }
      case 'cloud_sync_status': return { backends: [] }
      case 'cloud_sync_workers': return { workers: [] }
      case 'memory_stats': return { pending: 0 }
      case 'memory_prompt_status': return { enabled: false, preview_bytes: 0 }
      case 'extension_list':
        if (scenario === 'first-view') await registry.promise
        if (failRegistry) {
          failRegistry = false
          throw new Error('fixture registry failed')
        }
        return installed()
      case 'extension_start':
        assert.equal(args.locale, 'zh-CN')
        if (failStart) {
          failStart = false
          wc.send('kode:event', 'extension-progress', { id, message: 'stale step', step: 1, total: 6 })
          throw new Error('fixture install failed')
        }
        wc.send('kode:event', 'extension-progress', { id, message, step: 4, total: 6, percent: 50 })
        await host.promise
        running = true
        wc.send('kode:event', 'extensions-changed', null)
        return { url, pid: process.pid }
      case 'shared_runtime_sessions': return { sessions: shared, runtimes: { dsh: running } }
      case 'shared_runtime_runtimes': return { runtimes: { dsh: running } }
      case 'extension_view_show': return views.show(args)
      case 'extension_view_hide': return views.hide(args.extension, args.view)
      case 'extension_view_post':
        if (args.message?.panel === 'kode-bots') managerOpened++
        if (args.message?.type === 'kode-open-bot') openedBots.push(args.message.botId)
        return views.post(args)
      default: return []
    }
  })
  await window.loadURL('kode-app://gui/')
  const count = command => calls.filter(name => name === command).length
  if (first) {
    const assertUnselected = async () => {
      assert.equal(readMode(), 'choose')
      assert.equal(await run('seen.root || seen.chooser'), false)
      for (const command of ['set_session_view', 'extension_start', 'extension_view_show', 'get_persisted_tabs', 'shared_runtime_sessions']) {
        assert.equal(count(command), 0, command + ' ran before mode selection')
      }
    }
    await until('workspace discovery', () => calls.includes('extension_list'))
    assert.equal(count('list_backends'), 1)
    assert.ok(calls.indexOf('list_backends') < calls.indexOf('extension_list'))
    if (scenario === 'first-view') {
      // Allow a full renderer polling interval while the registry stays locked.
      await run('new Promise(resolve => setTimeout(resolve, 2100))')
      assert.equal(await run("!!document.querySelector('.startup-overlay') && !seen.setup"), true)
      await assertUnselected()
      registry.resolve()
    } else {
      await until('registry failure', () => run("!!document.querySelector('.retry-setup') && document.querySelector('.startup-error').innerText.includes('fixture registry failed')"))
      assert.equal(await run('seen.setup'), false)
      await assertUnselected()
      await run("document.querySelector('.retry-setup').click()")
    }
    await until('mode choices', () => run("document.querySelectorAll('.setup button:enabled').length === 2"))
    assert.equal(count('get_startup_mode'), 1)
    assert.equal(count('list_backends'), 1, 'retry repeated a completed step')
    assert.equal(count('extension_list'), scenario === 'first-tui' ? 2 : 1)
    await assertUnselected()
    const choose = () => run("document.querySelector('#title-" + mode + "').closest('button').click()")
    await choose()
    if (scenario === 'first-tui') {
      await until('write failure', () => run("document.querySelector('.setup [role=alert]')?.innerText.includes('fixture write failed')"))
      assert.equal(readMode(), 'choose')
      assert.equal(await run('seen.root'), false)
      await choose()
    }
  }
  const tuiReady = () => run("!!document.querySelector('#backend-select') && !document.querySelector('.setup, .mode-cover, .startup-overlay')")
  const switchFromSettings = async () => {
    assert.equal(await run(`!!document.querySelector('.rail [aria-label="DSH"]')`), false)
    await run(`document.querySelector('.rail [aria-label="设置"]').click()`)
    await until('mode settings', () => run("!!document.querySelector('.mode-tab')"))
    await run("document.querySelector('.mode-tab').click()")
    await until('DSH switch', () => run("document.querySelector('button.mode-switch:enabled')?.innerText.includes('DSH')"))
    await run("document.querySelector('button.mode-switch').click()")
  }
  if (mode === 'tui') {
    await until('TUI ready', tuiReady)
    assert.equal(readMode(), 'tui')
    assert.equal(calls.includes('extension_start') || calls.includes('extension_view_show'), false)
    if (!first) {
      await until('queued notification needs DSH', () => run("!!document.querySelector('.mode-context')"))
      assert.equal(count('mutate_bots'), 0, 'opening a notification replaced or marked the missing DSH main read')
      assert.equal(count('spawn_session'), 0)
      assert.equal(readMode(), 'tui')
      await run("document.querySelector('.nav-close').click()")
      await until('cancel notification', () => run("!document.querySelector('.mode-tab')"))
      await until('partner management', () => run("!!document.querySelector('.bot-nest-manage')"))
      await run("document.querySelector('.bot-nest-manage').click()")
      await until('confirm in settings', () => run("!!document.querySelector('.mode-context')"))
      assert.equal(readMode(), 'tui')
      assert.equal(count('extension_start'), 0)
      await run("document.querySelector('.nav-close').click()")
      await until('dismiss without switching', () => run("!document.querySelector('.mode-tab')"))
      await switchFromSettings()
    }
  }
  if (scenario === 'disabled-view') {
    await until('DSH unavailable', () => run("!!document.querySelector('.backdrop [role=alertdialog]')"))
    assert.equal(readMode(), 'view')
    assert.equal(await run('seen.tui || seen.chooser'), false)
    await run("document.querySelector('.backdrop [role=alertdialog] .actions button:nth-child(2)').click()")
    await until('explicit fallback to TUI', tuiReady)
    assert.equal(readMode(), 'tui')
  } else if (mode === 'view' || scenario === 'saved-tui') {
    if (scenario === 'retry-view') {
      await until('install failure', () => run("document.querySelector('[role=alertdialog]')?.innerText.includes('fixture install failed')"))
      assert.equal(readMode(), 'view')
      assert.equal(await run('seen.root'), false)
      await run("document.querySelector('[role=alertdialog] .actions button').click()")
    }
    await until('install progress', () => run(`document.querySelector('.mode-cover')?.innerText.includes("${message}")`))
    assert.equal(await run("document.querySelector('.mode-cover').innerText.includes('4/6')"), true)
    assert.equal(await run("document.querySelector('.mode-cover').innerText.includes('stale step')"), false)
    host.resolve()
    await until('hidden native page loading', () => navigating)
    assert.equal(dsh().view.getVisible(), false)
    assert.equal(await run("!!document.querySelector('.mode-cover')"), true)
    page.resolve()
    const viewReady = () => dsh()?.visible && run("!!document.querySelector('.root.ext-immersive') && !document.querySelector('.mode-cover')")
    await until('DSH ready', viewReady)
    assert.equal(dsh().view.getVisible(), true)
    assert.equal(await dsh().view.webContents.executeJavaScript('!!document.querySelector("#fixture") && !!window.kodeHost'), true)
    assert.equal(dsh().origin, 'http://127.0.0.1:' + JSON.parse(readFileSync(join(process.env.KODE_ELECTRON_USER_DATA, 'dsh-origin.json'), 'utf8')).port)
    assert.equal(readMode(), 'view')
    assert.equal(count('extension_start'), scenario === 'retry-view' ? 2 : 1)
    if (mode === 'view') assert.equal(await run('seen.tui || seen.chooser'), false, 'DSH launched through TUI')
    if (scenario === 'saved-tui') {
      const nativeView = dsh().view
      wc.send('kode:event', 'extension-view-action', { extension: id, view: 'dsh', action: 'leave', params: {} })
      await until('return to TUI', async () => !dsh().visible && await tuiReady())
      assert.equal(dsh().view.getVisible(), false)
      assert.equal(readMode(), 'tui')
      await switchFromSettings()
      await until('resume DSH', viewReady)
      assert.equal(readMode(), 'view')
      assert.ok(dsh().view === nativeView, 'returning to DSH replaced the native view')
      assert.equal(nativeView.getVisible(), true)
      assert.equal(count('extension_start'), 1, 'returning to DSH restarted a running host')
      assert.equal(count('get_persisted_tabs'), 1, 'a mode switch read startup tabs again')
      wc.send('kode:event', 'extension-view-action', { extension: id, view: 'dsh', action: 'panels', params: {} })
      wc.send('kode:event', 'extension-view-action', { extension: id, view: 'dsh', action: 'leave', params: {} })
      await until('TUI after canceling partner management', async () => !dsh().visible && await tuiReady())
      assert.equal(managerOpened, 0)
      await run("document.querySelector('.bot-nest-manage').click()")
      await until('partner settings', () => run("!!document.querySelector('.mode-context')"))
      assert.equal(readMode(), 'tui')
      await run("document.querySelector('button.mode-switch').click()")
      await until('resume partner management', () => managerOpened === 1 && viewReady())
      assert.equal(readMode(), 'view')
      assert.equal(count('extension_start'), 1)
      // Switching immediately after opening a second conversation should
      // select it even if the regular two-second poll has not run yet.
      shared = ['older', 'latest'].map((title, index) => ({
        id: 200 + index, runtime: 'dsh', runtime_session_id: title, backend_key: 'codex',
        title, model: 'fixture', status: 'busy', cwd: process.env.HOME,
      }))
      wc.send('kode:event', 'extension-view-action', { extension: id, view: 'dsh', action: 'switch-view', params: { to: 'tui', session: 'latest' } })
      await until('preserve active conversation', () => run("document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith('latest,')"))
      assert.equal(readMode(), 'tui')
      assert.equal(count('shared_runtime_archive'), 0, 'switched a busy session mid-turn')
      assert.equal(count('kill_session'), 0)
      assert.deepEqual(openedBots, [])
      await run("document.querySelector('.bot-card').click()")
      await until('partner conversation settings', () => run("!!document.querySelector('.mode-context')"))
      await run("document.querySelector('button.mode-switch').click()")
      await until('resolve current DSH main', () => openedBots.length > 0 && viewReady())
      assert.deepEqual(openedBots, ['helper'])
      assert.equal(count('extension_start'), 1)
    }
  }
  assert.equal(await run('seen.setup'), first)
  assert.equal(await run("!!document.querySelector('.main-error')"), false)
  assert.deepEqual(await run('seen.errors'), [])
  assert.equal(calls.some(name => name === 'spawn_session' || name === 'spawn_shell'), false)
  views.destroy()
}
