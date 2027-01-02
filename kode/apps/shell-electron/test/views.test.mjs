import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { guardSubframeNavigation } from '../web-policy.mjs'
import { compileFunction, runInNewContext } from 'node:vm'
import {
  CONSOLE_ERROR_MAX_FRAMES,
  FIRST_INTERACTION_EVENTS,
  RENDERER_ERROR_EVENTS,
  WALLPAPER_DIAGNOSTIC_EVENT,
  WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW,
  WALLPAPER_DIAGNOSTIC_WINDOW_MS,
  allowConsoleErrorDiagnostic,
  allowWallpaperDiagnostic,
  createViewDiagnostics,
  diagnosticId,
  diagnosticRoute,
  remoteScope,
  rendererError,
  resourceTimingDiagnostics,
  startupDiagnostics,
  viewTiming,
  wallpaperDiagnostics,
} from '../view-diagnostics.mjs'

const source = await readFile(new URL('../views.mjs', import.meta.url), 'utf8')
const body = source
  .slice(source.indexOf('export function extensionUrl('))
  .replace(/\bexport\s+(?=function|class)/g, '')

function fakeOrigin(port = 23456) {
  return {
    forwarded: [],
    closed: 0,
    async forward(raw) {
      this.forwarded.push(raw)
      const url = new URL(raw)
      url.port = String(port)
      return url
    },
    async close() { this.closed += 1 },
  }
}

function createHarness({ hideDebounceMs = 25, resolveDelayMs = 0, loadController, dshOrigin = fakeOrigin(), viewRecord, platform = process.platform } = {}) {
  let nowValue = 1000
  let backendUrl = 'http://127.0.0.1:6712/'
  const events = []
  const calls = []
  const createdViews = []
  const extensionSession = {
    setProxy: async () => {},
    resolveProxy: async () => 'DIRECT',
    clearCache: async () => {},
    clearStorageData: async () => {},
  }

  class MockWebContents extends EventEmitter {
    constructor() {
      super()
      this.destroyed = false
      this.executed = []
      this.loadedUrls = []
      this.mainFrame = { url: '' }
      this.session = extensionSession
      this.title = ''
    }
    isDestroyed() { return this.destroyed }
    close() { this.destroyed = true; this.emit('destroyed') }
    getTitle() { return this.title }
    send(channel, value) { calls.push([channel, value]) }
    setWindowOpenHandler(fn) { this.windowOpenHandler = fn }
    async executeJavaScript(script) {
      this.executed.push(script)
      return true
    }
    loadURL(href) {
      this.loadedUrls.push(href)
      this.mainFrame.url = href
      calls.push(['loadURL', href])
      if (loadController) return loadController(this, href)
      return Promise.resolve()
    }
  }

  class MockWebContentsView {
    constructor(options) {
      this.options = options
      this.webContents = new MockWebContents()
      this.bounds = { x: 0, y: 0, width: 0, height: 0 }
      this.visible = true
      createdViews.push(this)
    }
    setBounds(rect) {
      this.bounds = rect
      calls.push(['setBounds', rect])
    }
    getBounds() { return this.bounds }
    setVisible(flag) {
      this.visible = flag
      calls.push(['setVisible', flag])
    }
  }

  let windowDestroyed = false
  let windowFullScreen = false
  let windowSimpleFullScreen = false
  const windowTitles = []
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => windowDestroyed,
    isFullScreen: () => windowFullScreen,
    isSimpleFullScreen: () => windowSimpleFullScreen,
    setTitle(next) {
      windowTitles.push(next)
      calls.push(['setTitle', next])
    },
    contentView: {
      addChildView(view) { calls.push(['addChildView', createdViews.indexOf(view)]) },
      removeChildView(view) { calls.push(['removeChildView', createdViews.indexOf(view)]) },
    },
    webContents: {
      isDestroyed: () => false,
      setBackgroundThrottling: value => assert.equal(value, true),
      send(...args) { calls.push(args) },
      focus() { calls.push(['windowFocus']) },
    },
  })

  let resolveCount = 0
  const engine = {
    child: { pid: 4242 },
    async invoke(command) {
      if (command === 'extension_resolve_view') {
        resolveCount += 1
        if (resolveDelayMs > 0) await new Promise(r => setTimeout(r, resolveDelayMs))
        return {
          url: backendUrl,
          pid: resolveCount,
          contribution: { drag_region: null, html_attributes: {} },
        }
      }
      if (command === 'extension_list') {
        return [{ id: 'kode.new-ui', dir: '/tmp/dsh', manifest: { version: '1.0.0' } }]
      }
      throw new Error('Unexpected command: ' + command)
    },
  }

  const desktop = {
    refresh() { calls.push(['desktopRefresh']) },
    hideOwner() { calls.push(['desktopHide']) },
    closeOwner() { calls.push(['desktopClose']) },
    windowOpen() { return null },
    childCreated() {},
  }
  const browser = {
    restack() { calls.push(['browserRestack']) },
    hideOwner() { calls.push(['browserHide']) },
    closeOwner() { calls.push(['browserClose']) },
  }

  const mocks = {
    process: Object.create(process, { platform: { value: platform } }),
    guardSubframeNavigation,
    powerMonitor: Object.assign(new EventEmitter(), { isOnBatteryPower: () => false }),
    WebContentsView: MockWebContentsView,
    app: { getPath: () => '/tmp', getVersion: () => '0.2.2-test' },
    session: { fromPartition: () => extensionSession },
    shell: { openExternal: async () => {} },
    readFile: async path => {
      if (String(path).endsWith('embed.js')) return '/*embed*/__KODE_EMBED_CONFIG__'
      if (viewRecord && String(path).endsWith('.dsh-view.json')) return JSON.stringify(viewRecord)
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    join,
    homedir: () => '/tmp',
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
    configureExtensionProxy: async () => {},
    prepareExtensionAssets: async () => false,
    recoverExtensionStyles: async () => false,
    StableOrigin: class { constructor() { throw new Error('Tests inject dshOrigin') } },
  }

  const { Views, sanitizeWindowTitle } = compileFunction(
    `${body}\nreturn { Views, extensionUrl, viewBounds, sanitizeWindowTitle }`,
    Object.keys(mocks),
  )(...Object.values(mocks))

  const log = (event, record, details = {}) => {
    events.push({
      event,
      view: diagnosticId([record.extension, record.name]),
      ...(record.fragment ? { route: diagnosticId(record.fragment) } : {}),
      ...details,
    })
  }

  const views = new Views(
    window,
    engine,
    { shell: '/tmp/shell', embed: '/tmp/embed.js' },
    desktop,
    browser,
    { hideDebounceMs, now: () => nowValue, log, dshOrigin },
  )

  return {
    views,
    window,
    sanitizeWindowTitle,
    dshOrigin,
    setBackend: url => { backendUrl = url },
    setWindowDestroyed: flag => { windowDestroyed = Boolean(flag) },
    setWindowFullScreen: flag => { windowFullScreen = Boolean(flag) },
    setWindowSimpleFullScreen: flag => { windowSimpleFullScreen = Boolean(flag) },
    windowTitles,
    powerMonitor: mocks.powerMonitor,
    events,
    calls,
    createdViews,
    getResolveCount: () => resolveCount,
    advanceNow: delta => { nowValue += delta },
  }
}

test('view diagnostics separate Electron load milestones, navigation, and whitelisted DSH hydration events', async t => {
  let loadGate
  const h = createHarness({
    hideDebounceMs: 25,
    loadController: () => new Promise(resolve => { loadGate = resolve }),
  })
  t.after(() => h.views.destroy())

  const showing = h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1000, height: 700 },
    fragment: 'kode-open-session=alpha',
  })

  while (!h.createdViews.length) await new Promise(r => setTimeout(r, 5))
  const wc = h.createdViews[0].webContents

  h.advanceNow(180)
  wc.emit('dom-ready')

  h.advanceNow(240)
  wc.emit('did-finish-load')

  h.advanceNow(30)
  loadGate()
  await showing

  h.advanceNow(70)
  wc.emit('did-navigate-in-page', {}, 'http://127.0.0.1:6712/?token=secret#kode-open-session=beta', true)

  h.advanceNow(300)
  const record = h.views.get('kode.new-ui', 'dsh')
  await h.views.diagnose(record, {
    level: 'info',
    event: 'dsh-startup',
    message: 'composer-editable page_ms=790',
  })

  const byEvent = name => h.events.find(e => e.event === name)
  assert.deepEqual(byEvent('create'), {
    event: 'create',
    view: diagnosticId(['kode.new-ui', 'dsh']),
    route: diagnosticId('kode-open-session=alpha'),
    phase: 'electron-load',
    elapsedMs: 0,
  })
  assert.equal(byEvent('dom-ready').phase, 'electron-load')
  assert.equal(byEvent('dom-ready').elapsedMs, 180)
  assert.equal(byEvent('did-finish-load').phase, 'electron-load')
  assert.equal(byEvent('did-finish-load').elapsedMs, 420)
  assert.equal(byEvent('did-finish-load').sinceDomReadyMs, 240)
  assert.equal(byEvent('show').phase, 'electron-load')
  assert.equal(byEvent('show').initial, true)
  assert.equal(byEvent('show').elapsedMs, 450)

  const nav = byEvent('did-navigate-in-page')
  assert.equal(nav.phase, 'navigation')
  assert.equal(nav.fromRoute, diagnosticId('kode-open-session=alpha'))
  assert.equal(nav.route, diagnosticId('kode-open-session=beta'))
  assert.equal(nav.mainFrame, true)
  assert.doesNotMatch(JSON.stringify(nav), /secret|127\.0\.0\.1|beta|alpha/)

  const hydration = byEvent('dsh-startup')
  assert.equal(hydration.phase, 'dsh-hydration')
  assert.equal(hydration.stage, 'composer-editable')
  assert.equal(hydration.pageMs, 790)
  assert.equal(hydration.elapsedMs, 820)
  assert.equal(hydration.sinceDomReadyMs, 640)
  assert.equal(hydration.sinceFinishLoadMs, 400)
})

test('short hide/show flicker within debounce window does not hide or interrupt in-flight load', async t => {
  let loadGate
  const h = createHarness({
    hideDebounceMs: 40,
    loadController: () => new Promise(resolve => { loadGate = resolve }),
  })
  t.after(() => h.views.destroy())

  const show1 = h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 800, height: 600 },
    fragment: 'kode-open-session=first',
  })

  while (!h.createdViews.length) await new Promise(r => setTimeout(r, 5))
  const callsBeforeFlicker = h.calls.length
  h.views.hide('kode.new-ui')
  await new Promise(r => setTimeout(r, 10))
  const show2 = h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 800, height: 600 },
    fragment: 'kode-open-session=second',
  })

  loadGate()
  await Promise.all([show1, show2])
  await new Promise(r => setTimeout(r, 55))

  assert.equal(h.createdViews.length, 1)
  assert.equal(h.views.get('kode.new-ui', 'dsh').visible, true)
  assert.equal(h.calls.slice(callsBeforeFlicker).some(([op, arg]) => op === 'setVisible' && arg === false), false)
  assert.equal(h.events.some(e => e.event === 'hide'), false)
  assert.equal(h.events.filter(e => e.event === 'show').length, 1)
  assert.equal(h.events.filter(e => e.event === 'route-change').length, 1)
})

test('genuine hide commits after debounce and blocks stale in-flight show from covering overlays', async t => {
  let loadGate
  const h = createHarness({
    hideDebounceMs: 20,
    loadController: () => new Promise(resolve => { loadGate = resolve }),
  })
  t.after(() => h.views.destroy())

  const show1 = h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 800, height: 600 },
  })
  while (!h.createdViews.length) await new Promise(r => setTimeout(r, 5))

  // Modal opens before load completes.
  h.views.hide('kode.new-ui')
  loadGate()
  await show1
  await new Promise(r => setTimeout(r, 35))

  const record = h.views.get('kode.new-ui', 'dsh')
  assert.equal(record.visible, false)
  assert.equal(h.events.some(e => e.event === 'hide'), false)
  assert.equal(h.events.some(e => e.event === 'show'), false)

  // Duplicate hide while already hidden must not log a hide either.
  h.views.hide('kode.new-ui')
  await new Promise(r => setTimeout(r, 35))
  assert.equal(h.events.some(e => e.event === 'hide'), false)

  // Closing the modal re-shows the view cleanly.
  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 800, height: 600 },
  })
  assert.equal(record.visible, true)
  assert.equal(h.events.filter(e => e.event === 'show').length, 1)
})

test('same-bounds show avoids redundant restack while explicit restack and concurrent creates behave cleanly', async t => {
  const h = createHarness({ hideDebounceMs: 20, resolveDelayMs: 15 })
  t.after(() => h.views.destroy())

  await Promise.all([
    h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } }),
    h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } }),
  ])
  assert.equal(h.getResolveCount(), 1)
  assert.equal(h.createdViews.length, 1)
  const addCountAfterInitial = h.calls.filter(([op]) => op === 'addChildView').length
  assert.equal(addCountAfterInitial, 2)

  // Identical bounds show without restack should be a no-op.
  const callsBeforeRedundant = h.calls.filter(([op]) => op === 'addChildView').length
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  assert.equal(h.calls.filter(([op]) => op === 'addChildView').length, callsBeforeRedundant)
  assert.equal(h.events.filter(e => e.event === 'show').length, 1)

  // Explicit restack re-adds child view and logs 'restack'.
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 }, restack: true })
  assert.equal(h.calls.filter(([op]) => op === 'addChildView').length, callsBeforeRedundant + 1)
  assert.equal(h.events.filter(e => e.event === 'restack').length, 1)

  // closeExtension hides and closes synchronously.
  h.views.closeExtension('kode.new-ui')
  assert.equal(h.views.get('kode.new-ui', 'dsh'), undefined)
  assert.equal(h.events.filter(e => e.event === 'hide').length, 1)
  assert.equal(h.events.filter(e => e.event === 'close').length, 1)
})

test('views writes diagnostics cleanly to disk via createViewDiagnostics', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-views-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'view-diagnostics.jsonl')
  const log = createViewDiagnostics(file, () => ({ version: '0.2.2' }))
  const record = {
    extension: 'kode.new-ui',
    name: 'dsh',
    metrics: { createdAt: 100, loadStartedAt: 110, domReadyAt: 260, finishLoadAt: 410 },
  }
  await log('dsh-startup', record, {
    ...startupDiagnostics({ event: 'dsh-startup', message: 'session-opened page_ms=520' }),
    ...viewTiming(record, 620),
  })
  const parsed = JSON.parse((await readFile(file, 'utf8')).trim())
  assert.equal(parsed.event, 'dsh-startup')
  assert.equal(parsed.phase, 'dsh-hydration')
  assert.equal(parsed.stage, 'session-opened')
  assert.equal(parsed.pageMs, 520)
  assert.equal(parsed.elapsedMs, 520)
  assert.equal(parsed.sinceFinishLoadMs, 210)
})

test('DSH stays hidden before document readiness and failed navigation cleans up', async t => {
  let rejectLoad
  const h = createHarness({
    hideDebounceMs: 20,
    loadController: () => new Promise((_resolve, reject) => { rejectLoad = reject }),
  })
  t.after(() => h.views.destroy())

  const opening = h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 800, height: 600 },
  })
  while (!h.createdViews.length) await new Promise(r => setTimeout(r, 5))
  const native = h.createdViews[0]
  assert.equal(native.visible, false)
  assert.equal(h.views.get('kode.new-ui', 'dsh').visible, false)

  rejectLoad(new Error('load failed'))
  await assert.rejects(opening, /load failed/)
  assert.equal(native.webContents.isDestroyed(), true)
  assert.equal(h.views.get('kode.new-ui', 'dsh'), undefined)
  assert.equal(h.views.creating.size, 0)
})

test('multiple views of the same extension hide and show independently without cancelling each other', async t => {
  const h = createHarness({ hideDebounceMs: 20 })
  t.after(() => h.views.destroy())

  await h.views.show({ extension: 'kode.multi', view: 'main', rect: { x: 0, y: 0, width: 800, height: 600 } })
  await h.views.show({ extension: 'kode.multi', view: 'panel', rect: { x: 0, y: 0, width: 400, height: 600 } })
  assert.equal(h.views.get('kode.multi', 'main').visible, true)
  assert.equal(h.views.get('kode.multi', 'panel').visible, true)

  // Hiding main while re-showing panel must still hide main and keep panel visible.
  h.views.hide('kode.multi', 'main')
  await h.views.show({ extension: 'kode.multi', view: 'panel', rect: { x: 10, y: 0, width: 400, height: 600 } })
  await new Promise(r => setTimeout(r, 35))

  assert.equal(h.views.get('kode.multi', 'main').visible, false)
  assert.equal(h.views.get('kode.multi', 'panel').visible, true)
})

test('Views.destroy() during in-flight createView aborts at every async boundary and blocks late attaches', async () => {
  // 1. destroy() while extension_resolve_view is pending
  {
    const h = createHarness({ hideDebounceMs: 10, resolveDelayMs: 30 })
    const showing = h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
    await new Promise(r => setTimeout(r, 5))
    h.views.destroy()
    await showing

    assert.equal(h.createdViews.length, 0, 'destroyed Views must not construct WebContentsView after late resolve')
    assert.equal(h.views.items.size, 0)
    assert.equal(h.calls.some(([op]) => op === 'addChildView'), false)

    // Subsequent show() after destroy() must remain a no-op.
    await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
    assert.equal(h.createdViews.length, 0)
  }

  // 2. destroy() while loadURL is in flight
  {
    let resolveLoad
    const h = createHarness({
      hideDebounceMs: 10,
      loadController: () => new Promise(resolve => { resolveLoad = resolve }),
    })
    const showing = h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
    while (!h.createdViews.length) await new Promise(r => setTimeout(r, 5))
    const native = h.createdViews[0]
    h.views.destroy()
    assert.equal(native.webContents.isDestroyed(), true)
    assert.equal(h.views.items.size, 0)

    const callsAfterDestroy = h.calls.length
    resolveLoad()
    await showing
    assert.equal(h.views.items.size, 0)
    assert.equal(native.visible, false)
    assert.equal(h.calls.slice(callsAfterDestroy).some(([op, arg]) => op === 'setVisible' && arg === true), false)
    assert.equal(h.calls.slice(callsAfterDestroy).some(([op]) => op === 'addChildView'), false)
  }
})

test('GUI polling follows committed DSH coverage and the renderer receives power status and resume', async t => {
  const h = createHarness()
  t.after(() => h.views.destroy())
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  h.createdViews[0].webContents.emit('dom-ready')
  h.powerMonitor.emit('resume')
  h.views.hide('kode.new-ui', undefined, { immediate: true })
  assert.deepEqual(h.calls.filter(([name]) => name === 'kode:coverage'), [['kode:coverage', true], ['kode:coverage', false]])
  assert.ok(h.calls.some(([name, value]) => name === 'kode:power' && value?.onBattery === false && value?.thermalState === 'unknown'))
  assert.ok(h.calls.some(([name]) => name === 'kode:system-resume'))
})

test('hiding the last visible extension restores focus to the shell', async t => {
  const h = createHarness()
  t.after(() => h.views.destroy())
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  h.views.hide('kode.new-ui', 'dsh', { immediate: true })
  assert.equal(h.calls.filter(([name]) => name === 'windowFocus').length, 1)
  h.views.hide('kode.new-ui', 'dsh', { immediate: true })
  assert.equal(h.calls.filter(([name]) => name === 'windowFocus').length, 1)
})

test('DSH did-finish-load asks the GUI to re-push the update state, other views do not', async t => {
  const h = createHarness()
  t.after(() => h.views.destroy())
  const rect = { x: 0, y: 0, width: 800, height: 600 }
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect })
  const dsh = h.createdViews[0].webContents
  const refreshes = () => h.calls.filter(([name]) => name === 'kode:event')
  const refresh = ['kode:event', 'extension-view-action',
    { extension: 'kode.new-ui', view: 'dsh', action: 'app-update-state', params: {} }]

  dsh.emit('did-finish-load')
  assert.deepEqual(refreshes(), [refresh])
  // A DSH reload loses the renderer state again.
  dsh.emit('did-finish-load')
  assert.deepEqual(refreshes(), [refresh, refresh])

  await h.views.show({ extension: 'kode.multi', view: 'main', rect })
  h.createdViews[1].webContents.emit('did-finish-load')
  assert.equal(refreshes().length, 2)
})

test('DSH is shown at DOM readiness while subresources are still loading', { timeout: 2000 }, async t => {
  let finishLoad
  const h = createHarness({ loadController: () => new Promise(resolve => { finishLoad = resolve }) })
  t.after(() => h.views.destroy())
  const showing = h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  while (!finishLoad) await new Promise(resolve => setImmediate(resolve))
  const [native] = h.createdViews
  assert.equal(native.visible, false)

  native.webContents.emit('dom-ready')
  await showing
  assert.equal(native.visible, true)
  assert.equal(h.events.some(row => row.event === 'did-finish-load'), false)

  native.webContents.emit('did-finish-load')
  finishLoad()
  assert.ok(h.calls.some(([channel, event, payload]) =>
    channel === 'kode:event' && event === 'extension-view-action' && payload.action === 'app-update-state'))
})

test('DSH loads its stable origin and a backend restart on another port keeps that origin', async t => {
  const bootId = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const h = createHarness({ viewRecord: { url: 'http://127.0.0.1:6712/?token=launch', bootId } })
  t.after(() => h.views.destroy())
  h.setBackend('http://127.0.0.1:6712/?token=launch')
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 }, fragment: 'kode-open-session=a' })
  const record = h.views.get('kode.new-ui', 'dsh')
  const wc = record.view.webContents
  assert.deepEqual(wc.loadedUrls, ['http://127.0.0.1:23456/?token=launch#kode-open-session=a'])
  assert.equal(record.origin, 'http://127.0.0.1:23456')
  assert.equal(record.url, 'http://127.0.0.1:6712/?token=launch')
  // The DSH ownership record names the backend, not the stable origin.
  assert.equal(record.bootId, bootId)
  assert.deepEqual(h.dshOrigin.forwarded, ['http://127.0.0.1:6712/?token=launch'])
  // Native bridges trust only the stable origin the page actually runs on.
  assert.equal(h.views.owner({ sender: wc, senderFrame: wc.mainFrame }), record)
  assert.equal(h.views.owner({ sender: wc, senderFrame: { url: 'http://127.0.0.1:6712/' } }), undefined)
  const navigation = { url: 'http://127.0.0.1:6712/other', preventDefault() { this.prevented = true } }
  wc.emit('will-navigate', navigation)
  assert.equal(navigation.prevented, true)

  for (const event of ['will-frame-navigate', 'will-redirect']) {
    const blocked = target => {
      const details = { url: target, isMainFrame: false, frame: { url: 'about:srcdoc' },
        preventDefault() { this.prevented = true } }
      wc.emit(event, details)
      return Boolean(details.prevented)
    }
    for (const target of ['http://127.0.0.1:6712/outside', 'https://example.test/', 'file:///tmp/preview.html']) {
      assert.equal(blocked(target), true, target)
    }
    for (const target of [record.origin + '/child', 'about:srcdoc', 'about:blank', 'kode-app://gui/',
      'data:text/html,preview', 'blob:null/preview']) {
      assert.equal(blocked(target), false, target)
    }
  }

  // In-place reconnect after the backend restarted elsewhere.
  h.setBackend('http://127.0.0.1:7001/?token=relaunch')
  await h.views.reconnect(record)
  assert.equal(wc.loadedUrls.at(-1), 'http://127.0.0.1:23456/?token=relaunch')
  assert.equal(record.url, 'http://127.0.0.1:7001/?token=relaunch')
  assert.equal(h.views.get('kode.new-ui', 'dsh'), record)

  // A fresh view after Kode/extension restart lands on the same origin too.
  h.views.closeExtension('kode.new-ui')
  h.setBackend('http://127.0.0.1:7555/?token=third')
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  const reopened = h.views.get('kode.new-ui', 'dsh')
  assert.notEqual(reopened, record)
  assert.equal(reopened.origin, record.origin)
  assert.equal(reopened.bootId, undefined, 'a stale ownership record for another backend is ignored')
  assert.equal(reopened.view.webContents.loadedUrls.at(-1), 'http://127.0.0.1:23456/?token=third')

  h.views.destroy()
  assert.equal(h.dshOrigin.closed, 1)
})

test('reconnect refuses a changed origin and other extensions keep their own backend origin', async t => {
  const origin = fakeOrigin()
  const h = createHarness({ dshOrigin: origin })
  t.after(() => h.views.destroy())
  await h.views.show({ extension: 'kode.multi', view: 'main', rect: { x: 0, y: 0, width: 800, height: 600 } })
  const other = h.views.get('kode.multi', 'main')
  assert.equal(other.origin, 'http://127.0.0.1:6712')
  assert.deepEqual(other.view.webContents.loadedUrls, ['http://127.0.0.1:6712/'])
  assert.deepEqual(origin.forwarded, [])

  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  const record = h.views.get('kode.new-ui', 'dsh')
  origin.forward = async raw => Object.assign(new URL(raw), { port: '24000' })
  await assert.rejects(h.views.reconnect(record), /DSH origin changed/)
  assert.equal(record.view.webContents.loadedUrls.length, 1)

  // A backend URL outside loopback is never forwarded or loaded.
  h.setBackend('http://10.1.2.3:6712/')
  origin.forward = async () => assert.fail('non-loopback backend reached the forwarder')
  await assert.rejects(h.views.reconnect(record), /loopback origin/)
})

test('without a stable origin (disabled or failing) DSH still loads its backend directly', async t => {
  const h = createHarness({ dshOrigin: null })
  t.after(() => h.views.destroy())
  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  assert.equal(h.views.get('kode.new-ui', 'dsh').origin, 'http://127.0.0.1:6712')

  const failing = fakeOrigin()
  failing.forward = async () => { throw new Error('No free loopback port for the DSH stable origin') }
  const f = createHarness({ dshOrigin: failing })
  t.after(() => f.views.destroy())
  const warn = t.mock.method(console, 'warn', () => {})
  await f.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  assert.equal(f.views.get('kode.new-ui', 'dsh').origin, 'http://127.0.0.1:6712')
  assert.match(String(warn.mock.calls[0].arguments.join(' ')), /stable origin unavailable/)
})

test('extension-preload and embed.js forward sanitized wallpaper timing through Views.diagnose into view-diagnostics.jsonl with strict whitelist and rate limits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-wallpaper-diag-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const diagFile = join(dir, 'view-diagnostics.jsonl')
  const diskLog = createViewDiagnostics(diagFile, () => ({ version: '0.2.2-test' }))

  const h = createHarness()
  t.after(() => h.views.destroy())
  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1000, height: 700 },
    fragment: 'kode-open-session=secret-session-alpha',
  })
  await h.views.show({
    extension: 'kode.multi',
    view: 'main',
    rect: { x: 0, y: 0, width: 600, height: 400 },
  })
  const dshRecord = h.views.get('kode.new-ui', 'dsh')
  const otherRecord = h.views.get('kode.multi', 'main')
  const dshWc = dshRecord.view.webContents
  h.advanceNow(150)
  dshWc.emit('dom-ready')
  h.advanceNow(200)
  dshWc.emit('did-finish-load')

  // Mirror every Views log event onto disk view-diagnostics.jsonl as well.
  const baseLog = h.views.log
  const diskWrites = []
  h.views.log = (event, record, details) => {
    baseLog(event, record, details)
    const write = diskLog(event, record, details)
    diskWrites.push(write)
    return write
  }

  // 1) Evaluate extension-preload.cjs and capture exposed kodeDesktop.reportWallpaperTiming.
  const preloadSource = await readFile(new URL('../extension-preload.cjs', import.meta.url), 'utf8')
  const exposed = new Map()
  const preloadRequests = []
  const preloadFn = compileFunction(preloadSource, ['require', 'process', 'performance', 'document', 'MutationObserver', 'window', 'Event', 'Buffer'])
  preloadFn(
    name => {
      assert.equal(name, 'electron')
      return {
        contextBridge: { exposeInMainWorld: (key, api) => exposed.set(key, api) },
        ipcRenderer: {
          invoke: async (channel, action, params) => {
            preloadRequests.push({ channel, action, params })
            if (channel === 'kode:view-request' && action === 'view-diag') {
              await h.views.diagnose(dshRecord, params)
            }
          },
          on() {},
          removeListener() {},
          send() {},
        },
        webUtils: { getPathForFile: () => '' },
      }
    },
    { argv: [], platform: 'darwin' },
    { setResourceTimingBufferSize() {} },
    { documentElement: { setAttribute() {}, toggleAttribute() {}, hasAttribute: () => false } },
    class { observe() {} disconnect() {} },
    { dispatchEvent() {} },
    class {},
    Buffer,
  )
  const preloadDesktop = exposed.get('kodeDesktop')
  assert.equal(typeof preloadDesktop?.reportWallpaperTiming, 'function')

  // Valid video-src-set -> loadeddata -> playing sequence with injected sensitive/unknown fields.
  h.advanceNow(50)
  assert.equal(preloadDesktop.reportWallpaperTiming({
    navId: 1,
    stage: 'video-src-set',
    elapsedMs: 12,
    pageMs: 412,
    hintUsed: true,
    partnerMain: true,
    hostKind: 'local',
    mode: 'motion',
    url: 'http://127.0.0.1:6712/api/kode/avatars/background?avatar=gallery%2Fkanade&token=tok_live_secret',
    path: '/Users/alice/.kode/avatars/kanade/video.mp4',
    sessionId: 'sess-private-999',
    avatarId: 'gallery/kanade',
    token: 'tok_live_secret',
  }), true)

  h.advanceNow(64)
  assert.equal(preloadDesktop.reportWallpaperTiming({
    navId: 1,
    stage: 'loadeddata',
    elapsedMs: 76,
    pageMs: 476,
    hintUsed: true,
    cacheLikely: false,
    partnerMain: true,
    pooledHit: true,
    hostKind: 'local',
    mode: 'motion',
    readyState: 2,
    extraSecret: 'leak-attempt',
  }), true)

  h.advanceNow(18)
  assert.equal(preloadDesktop.reportWallpaperTiming({
    navId: 1,
    stage: 'playing',
    elapsedMs: 94,
    pageMs: 494,
    hintUsed: true,
    cacheLikely: false,
    partnerMain: true,
    pooledHit: true,
    hostKind: 'local',
    mode: 'motion',
    readyState: 4,
  }), true)

  // Invalid stages and non-objects are rejected before IPC.
  const ipcBeforeInvalid = preloadRequests.length
  assert.equal(preloadDesktop.reportWallpaperTiming({ stage: 'evil-stage', elapsedMs: 10, token: 'tok_live_secret' }), false)
  assert.equal(preloadDesktop.reportWallpaperTiming({ elapsedMs: 10 }), false)
  assert.equal(preloadDesktop.reportWallpaperTiming(null), false)
  assert.equal(preloadDesktop.reportWallpaperTiming(['playing']), false)
  assert.equal(preloadRequests.length, ipcBeforeInvalid, 'invalid stages must not invoke IPC')

  // Direct diagnose calls with non-finite numbers, invalid stage, or non-DSH view.
  await h.views.diagnose(dshRecord, {
    event: 'wallpaper-timing',
    stage: 'evil-direct-stage',
    pageMs: 500,
    token: 'tok_direct_secret',
  })
  await h.views.diagnose(otherRecord, {
    event: 'wallpaper-timing',
    stage: 'playing',
    elapsedMs: 30,
    pageMs: 530,
  })
  await h.views.diagnose(dshRecord, {
    event: 'wallpaper-timing',
    stage: 'canplay',
    navId: -5,
    elapsedMs: Number.NaN,
    pageMs: Number.POSITIVE_INFINITY,
    readyState: 99,
    url: 'https://private.example/bg.mp4?token=tok_direct_secret',
    sessionId: 'sess-private-999',
  })

  await Promise.all(diskWrites)
  const wallpaperEvents = h.events.filter(e => e.event === 'wallpaper-timing')
  assert.equal(wallpaperEvents.length, 4)
  assert.deepEqual(wallpaperEvents.map(e => [e.stage, e.rendererElapsedMs, e.pageMs]), [
    ['video-src-set', 12, 412],
    ['loadeddata', 76, 476],
    ['playing', 94, 494],
    ['canplay', undefined, undefined],
  ])
  // Main-process viewTiming.elapsedMs is preserved alongside rendererElapsedMs.
  assert.equal(wallpaperEvents[0].elapsedMs, 400)
  assert.equal(wallpaperEvents[2].elapsedMs, 482)
  assert.equal(wallpaperEvents[2].readyState, 4)
  assert.equal(wallpaperEvents[2].hintUsed, true)
  assert.equal(wallpaperEvents[2].cacheLikely, false)
  assert.equal(wallpaperEvents[2].partnerMain, true)
  assert.equal(wallpaperEvents[2].pooledHit, true)
  assert.equal(wallpaperEvents[2].mode, 'motion')
  assert.equal(wallpaperEvents[2].hostKind, 'local')
  assert.equal(h.events.some(e => e.event === 'view-diag'), false, 'rejected wallpaper-timing never falls through to view-diag')

  // 2) Verify deploy/embed.js attaches reportWallpaperTiming to extensible kodeDesktop without defining kodeDesktop in Tauri.
  const embedTemplate = await readFile(new URL('../../../deploy/embed.js', import.meta.url), 'utf8')
  const embedScript = embedTemplate.replace('__KODE_EMBED_CONFIG__', JSON.stringify({
    platform: 'macos',
    localDsh: true,
    attributes: {},
    drag: null,
  }))
  const embedRequests = []
  const makeEmbedWindow = desktopObj => {
    const win = {
      kodeHost: { version: 1, request: async (action, params) => { embedRequests.push({ action, params }) } },
      ...(desktopObj ? { kodeDesktop: desktopObj } : {}),
      __kodeWallpaperTiming: [{ stage: 'session-opened', navId: 2, elapsedMs: 0, pageMs: 50, hintUsed: true, url: 'https://secret.example/a.mp4' }],
      addEventListener() {},
      dispatchEvent: () => true,
    }
    win.top = win
    win.window = win
    const doc = {
      readyState: 'complete',
      head: {},
      body: { innerText: 'ready' },
      documentElement: { style: { setProperty() {} }, setAttribute() {}, appendChild() {} },
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, setAttribute() {}, append() {}, remove() {} }),
      addEventListener() {},
    }
    win.document = doc
    runInNewContext(embedScript, {
      window: win,
      document: doc,
      URL,
      location: new URL('http://127.0.0.1:23456/'),
      matchMedia: () => ({ matches: true }),
      MutationObserver: class { observe() {} disconnect() {} },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
      Element: class {},
      setTimeout: () => 0,
      clearTimeout() {},
    })
    return win
  }

  const tauriWin = makeEmbedWindow(undefined)
  assert.equal(tauriWin.kodeDesktop, undefined, 'embed.js must leave window.kodeDesktop undefined when absent (Tauri)')
  assert.equal(embedRequests.length, 0)

  const extensibleDesktop = {}
  makeEmbedWindow(extensibleDesktop)
  assert.equal(typeof extensibleDesktop.reportWallpaperTiming, 'function')
  assert.equal(embedRequests.length, 1, 'flushed pre-buffered __kodeWallpaperTiming entry once')
  assert.equal(embedRequests[0].params.stage, 'session-opened')
  assert.equal('url' in embedRequests[0].params, false, 'embed.js strips non-whitelisted fields before request()')

  // 3) Rate limit: flooding Views.diagnose stops at WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW and resumes after window elapses.
  const countBeforeFlood = h.events.filter(e => e.event === 'wallpaper-timing').length
  for (let i = 0; i < WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW + 20; i += 1) {
    await h.views.diagnose(dshRecord, { event: 'wallpaper-timing', stage: 'session-opened', navId: 100 + i, elapsedMs: 0, pageMs: 1000 + i })
  }
  const countAfterFlood = h.events.filter(e => e.event === 'wallpaper-timing').length
  assert.equal(countAfterFlood, WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW, 'per-window cap prevents log flooding')

  h.advanceNow(WALLPAPER_DIAGNOSTIC_WINDOW_MS)
  await h.views.diagnose(dshRecord, { event: 'wallpaper-timing', stage: 'playing', navId: 999, elapsedMs: 45, pageMs: 12045 })
  assert.equal(h.events.filter(e => e.event === 'wallpaper-timing').length, WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW + 1)

  await Promise.all(diskWrites)
  const rawJsonl = await readFile(diagFile, 'utf8')
  assert.doesNotMatch(
    rawJsonl,
    /tok_live_secret|tok_direct_secret|kanade|alice|sess-private-999|secret-session-alpha|leak-attempt|evil-stage|evil-direct-stage|private\.example/,
  )
  const diskRows = rawJsonl.trim().split('\n').map(JSON.parse)
  assert.equal(diskRows.length, WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW + 1)
  assert.equal(diskRows[0].stage, 'video-src-set')
  assert.equal(diskRows[0].rendererElapsedMs, 12)
  assert.equal(diskRows[1].stage, 'loadeddata')
  assert.equal(diskRows[1].rendererElapsedMs, 76)
  assert.equal(diskRows[2].stage, 'playing')
  assert.equal(diskRows[2].rendererElapsedMs, 94)

  h.views.destroy()
  await Promise.all(diskWrites)
})

test('console-message error diagnostics preserve subscriber label, React error code, and hashed source while rate limiting storms', async t => {
  const h = createHarness()
  t.after(() => h.views.destroy())

  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1000, height: 700 },
    fragment: 'kode-open-session=alpha',
  })
  const wc = h.createdViews[0].webContents
  wc.emit('console-message', {
    level: 'error',
    message: [
      '[session-controller] subscriber failed: Error: Minified React error #185; secret-user-text',
      '    at getRootForUpdatedFiber (http://127.0.0.1:6712/plugins/??client.react-dom-client.js?token=tok_secret:29:48340)',
      '    at forceStoreRerender (http://127.0.0.1:6712/plugins/??client.react-dom-client.js:29:108610)',
      '    at useDirectory (http://127.0.0.1:6712/combo?token=tok_secret:747:12)',
      '    at notifySubscribers (http://127.0.0.1:6712/assets/index-DhwETCdw.js:88:14)',
      '    at ClientSessions.emit (http://127.0.0.1:6712/plugins/??dsh-api-session-controller.js:120:4)',
      '    at droppedSixthFrame (http://127.0.0.1:6712/plugins/??extra.js:1:1)',
    ].join('\n'),
    lineNumber: 88,
    sourceId: 'http://127.0.0.1:6712/plugins/??dsh-api-session-controller.js?token=tok_secret',
  })
  const errEvents = h.events.filter(e => e.event === 'console-error')
  assert.equal(errEvents.length, 1)
  assert.equal(errEvents[0].label, 'session-controller')
  assert.equal(errEvents[0].reactErrorCode, 185)
  assert.equal(errEvents[0].errorClass, 'Error')
  assert.equal(errEvents[0].line, 88)
  assert.equal(errEvents[0].source, diagnosticId('dsh-api-session-controller.js'))
  assert.equal(errEvents[0].frames.length, 5)
  assert.deepEqual(errEvents[0].frames[0], {
    fn: diagnosticId('getRootForUpdatedFiber'),
    source: diagnosticId('client.react-dom-client.js'),
    line: 29,
    column: 48340,
  })
  assert.deepEqual(errEvents[0].frames[2], {
    fn: diagnosticId('useDirectory'),
    source: diagnosticId('combo'),
    line: 747,
    column: 12,
  })
  assert.doesNotMatch(JSON.stringify(errEvents[0]), /secret-user-text|tok_secret|127\.0\.0\.1|droppedSixthFrame|getRootForUpdatedFiber|useDirectory/)

  // Storm cap prevents runaway React #185 loops from flooding disk I/O.
  for (let i = 0; i < 100; i += 1) {
    wc.emit('console-message', {
      level: 'error',
      message: '[client-store] subscriber failed: Error: Minified React error #185',
      lineNumber: 88,
    })
  }
  assert.equal(h.events.filter(e => e.event === 'console-error').length, 64)
})

test('DSH crash recovery ignores stale exits, coalesces, rebinds direct guards and stops looping', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = createHarness({ dshOrigin: null })
  t.after(() => h.views.destroy())
  const id = 'kode.new-ui'
  await h.views.show({ extension: id, view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  const record = h.views.get(id, 'dsh')
  const wc = record.view.webContents
  h.setBackend('http://127.0.0.1:7712/')
  h.views.backendExited({ id, pid: 99 })
  h.views.backendExited({ id: 'other', pid: 1 })
  assert.equal(record.recoveryTimer, undefined)
  for (const delay of [500, 2000, 8000]) {
    const pid = record.pid
    h.views.backendExited({ id, pid })
    h.views.backendExited({ id, pid })
    t.mock.timers.tick(delay)
    await record.reconnecting
    assert.equal(record.pid, pid + 1)
  }
  assert.equal(record.origin, 'http://127.0.0.1:7712')
  for (const event of ['will-navigate', 'will-frame-navigate']) {
    for (const port of [6712, 7712]) {
      const e = { isMainFrame: false, url: 'http://127.0.0.1:' + port + '/', preventDefault() { this.blocked = true } }
      wc.emit(event, e)
      assert.equal(Boolean(e.blocked), port === 6712)
    }
  }
  h.views.backendExited({ id, pid: record.pid })
  assert.equal(record.recoveryTimer, undefined)
  h.advanceNow(60001)
  h.views.backendExited({ id, pid: record.pid })
  assert.ok(record.recoveryTimer)
  h.views.close(record)
  t.mock.timers.tick(10000)
  assert.equal(h.getResolveCount(), 4)
})

test('sanitizeWindowTitle cleans control characters, trims, truncates to 120 chars, and falls back to Kode', () => {
  const h = createHarness()
  const { sanitizeWindowTitle } = h
  assert.equal(sanitizeWindowTitle(undefined), 'Kode')
  assert.equal(sanitizeWindowTitle(null), 'Kode')
  assert.equal(sanitizeWindowTitle(''), 'Kode')
  assert.equal(sanitizeWindowTitle('   \r\n\t\x00\x1f\x7f  '), 'Kode')
  assert.equal(sanitizeWindowTitle('  Bug\nFix\r\tTitle\x07  '), 'Bug Fix Title')
  assert.equal(sanitizeWindowTitle('Cindy'), 'Cindy')
  // C1 control characters (\u0080-\u009f) and Unicode bidi controls (\u202a-\u202e, \u2066-\u2069) are stripped.
  assert.equal(sanitizeWindowTitle('\u202eCindy\u202c'), 'Cindy')
  assert.equal(sanitizeWindowTitle('A\u0085B\u009bC\u2066D\u2069'), 'A B CD')
  assert.equal(sanitizeWindowTitle('\u0080\u009f\u202a\u202e\u2066\u2069'), 'Kode')
  const exact = 'a'.repeat(120)
  assert.equal(sanitizeWindowTitle(exact), exact)
  const long = 'b'.repeat(130)
  const truncated = sanitizeWindowTitle(long)
  assert.equal(Array.from(truncated).length, 120)
  assert.equal(truncated, `${'b'.repeat(119)}…`)
  // Surrogate pairs are truncated by code point, never split in half.
  const emojiLong = '🚀'.repeat(125)
  const emojiTruncated = sanitizeWindowTitle(emojiLong)
  assert.equal(Array.from(emojiTruncated).length, 120)
  assert.equal(emojiTruncated, `${'🚀'.repeat(119)}…`)
})

test('DSH view syncs page-title-updated only while visible and re-syncs getTitle when shown again', async t => {
  const h = createHarness({ hideDebounceMs: 0 })
  t.after(() => h.views.destroy())

  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1000, height: 700 },
  })
  const wc = h.createdViews[0].webContents
  // Initial show syncs empty title -> 'Kode'.
  assert.deepEqual(h.windowTitles, ['Kode'])

  // While visible, page-title-updated forwards sanitized title to window.setTitle.
  wc.title = 'Bug-macOS\nTitle · Bob'
  wc.emit('page-title-updated', {}, wc.title)
  assert.deepEqual(h.windowTitles, ['Kode', 'Bug-macOS Title · Bob'])

  // Geometry-only show while already visible does not redundantly overwrite title.
  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1200, height: 800 },
  })
  assert.deepEqual(h.windowTitles, ['Kode', 'Bug-macOS Title · Bob'])

  // While hidden (e.g. switched to TUI), page-title-updated must NOT touch window.setTitle.
  h.views.hide('kode.new-ui', 'dsh', { immediate: true })
  wc.title = 'Cindy'
  wc.emit('page-title-updated', {}, 'Cindy')
  assert.deepEqual(h.windowTitles, ['Kode', 'Bug-macOS Title · Bob'])

  // Switching back to DSH syncs contents.getTitle() immediately.
  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1200, height: 800 },
  })
  assert.deepEqual(h.windowTitles, ['Kode', 'Bug-macOS Title · Bob', 'Cindy'])

  // Guarded when window is destroyed.
  h.setWindowDestroyed(true)
  wc.emit('page-title-updated', {}, 'Should Ignore')
  assert.deepEqual(h.windowTitles, ['Kode', 'Bug-macOS Title · Bob', 'Cindy'])

  // Closing the view unregisters the page-title-updated listener.
  assert.equal(wc.listenerCount('page-title-updated'), 1)
  h.views.close(h.views.get('kode.new-ui', 'dsh'))
  assert.equal(wc.listenerCount('page-title-updated'), 0)
})

test('non-DSH extension views do not sync page-title-updated or overwrite window title on show', async t => {
  const h = createHarness({ hideDebounceMs: 0 })
  t.after(() => h.views.destroy())

  await h.views.show({
    extension: 'kode.team',
    view: 'team',
    rect: { x: 0, y: 0, width: 800, height: 600 },
  })
  const wc = h.createdViews[0].webContents
  assert.equal(wc.listenerCount('page-title-updated'), 0)
  wc.title = 'Team Channel'
  wc.emit('page-title-updated', {}, 'Team Channel')
  assert.deepEqual(h.windowTitles, [])
})

test('DSH page-title-updated during default 32ms hide debounce never overwrites restored TUI title', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = createHarness({ hideDebounceMs: 32 })
  t.after(() => h.views.destroy())

  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1000, height: 700 },
  })
  const record = h.views.get('kode.new-ui', 'dsh')
  const wc = record.view.webContents
  wc.title = 'Cindy'
  wc.emit('page-title-updated', {}, wc.title)
  assert.deepEqual(h.windowTitles, ['Kode', 'Cindy'])

  // Initiate a normal (non-immediate) hide with the default 32ms debounce.
  h.views.hide('kode.new-ui', 'dsh')
  assert.equal(record.visible, true)

  // Before the 32ms debounce commits, DSH fires page-title-updated; must NOT touch window.setTitle.
  t.mock.timers.tick(10)
  wc.title = 'Late DSH Title'
  wc.emit('page-title-updated', {}, wc.title)
  assert.deepEqual(h.windowTitles, ['Kode', 'Cindy'])

  // If show() cancels the pending hide before 32ms elapses, sync the latest DSH title immediately.
  await h.views.show({
    extension: 'kode.new-ui',
    view: 'dsh',
    rect: { x: 0, y: 0, width: 1000, height: 700 },
  })
  assert.deepEqual(h.windowTitles, ['Kode', 'Cindy', 'Late DSH Title'])

  // After a genuine debounced hide commits, page-title-updated stays blocked both before and after 32ms.
  h.views.hide('kode.new-ui', 'dsh')
  t.mock.timers.tick(16)
  wc.emit('page-title-updated', {}, 'Mid-Debounce Title')
  assert.deepEqual(h.windowTitles, ['Kode', 'Cindy', 'Late DSH Title'])
  t.mock.timers.tick(20)
  assert.equal(record.visible, false)
  wc.emit('page-title-updated', {}, 'Post-Hide Title')
  assert.deepEqual(h.windowTitles, ['Kode', 'Cindy', 'Late DSH Title'])
})

test('DSH view forwards kode:window-chrome on macOS across dom-ready, native/simple/HTML fullscreen, and cleans up listeners on destroy', async t => {
  const h = createHarness({ platform: 'darwin' })
  t.after(() => h.views.destroy())

  assert.equal('isHTMLFullScreen' in h.window, false, 'BrowserWindow has no isHTMLFullScreen method')

  // Non-DSH views do not attach window fullscreen listeners, pass fullscreen argv, or receive kode:window-chrome.
  await h.views.show({ extension: 'kode.multi', view: 'main', rect: { x: 0, y: 0, width: 600, height: 400 } })
  assert.equal(
    h.createdViews[0].options.webPreferences.additionalArguments.some(arg => arg.startsWith('--kode-window-chrome-fullscreen=')),
    false,
  )
  assert.equal(h.window.listenerCount('enter-full-screen'), 0)
  assert.equal(h.window.listenerCount('leave-full-screen'), 0)
  assert.equal(h.window.listenerCount('enter-html-full-screen'), 0)
  assert.equal(h.window.listenerCount('leave-html-full-screen'), 0)
  h.createdViews[0].webContents.emit('dom-ready')
  assert.equal(h.calls.filter(([name]) => name === 'kode:window-chrome').length, 0)

  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 1000, height: 700 } })
  const record = h.views.get('kode.new-ui', 'dsh')
  assert.equal(
    record.view.options.webPreferences.additionalArguments.includes('--kode-window-chrome-fullscreen=0'),
    true,
  )
  const wc = record.view.webContents
  const chromePayloads = () => h.calls.filter(([name]) => name === 'kode:window-chrome').map(([, payload]) => payload)

  assert.equal(h.window.listenerCount('enter-full-screen'), 1)
  assert.equal(h.window.listenerCount('leave-full-screen'), 1)
  assert.equal(h.window.listenerCount('enter-html-full-screen'), 1)
  assert.equal(h.window.listenerCount('leave-html-full-screen'), 1)

  // 1) Initial macOS windowed state on dom-ready.
  wc.emit('dom-ready')
  assert.deepEqual(chromePayloads(), [{ fullscreen: false, trafficLights: true }])

  // 2) Enter native fullscreen, reload (dom-ready resend), and exit native fullscreen.
  h.setWindowFullScreen(true)
  h.window.emit('enter-full-screen')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: true, trafficLights: false })

  wc.emit('dom-ready')
  assert.equal(chromePayloads().length, 3)
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: true, trafficLights: false })

  h.setWindowFullScreen(false)
  h.window.emit('leave-full-screen')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: false, trafficLights: true })

  // 3) Simple fullscreen on macOS does not emit enter/leave-full-screen; it is read as a state fallback on dom-ready.
  h.setWindowSimpleFullScreen(true)
  wc.emit('dom-ready')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: true, trafficLights: false })
  h.setWindowSimpleFullScreen(false)
  wc.emit('dom-ready')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: false, trafficLights: true })

  // 4) Enter HTML fullscreen, reload (dom-ready resend), overlap with native fullscreen, and exit HTML fullscreen.
  h.window.emit('enter-html-full-screen')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: true, trafficLights: false })

  wc.emit('dom-ready')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: true, trafficLights: false })

  h.setWindowFullScreen(true)
  h.window.emit('leave-html-full-screen')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: true, trafficLights: false })
  h.setWindowFullScreen(false)
  h.window.emit('leave-full-screen')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: false, trafficLights: true })

  h.window.emit('enter-html-full-screen')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: true, trafficLights: false })
  h.window.emit('leave-html-full-screen')
  assert.deepEqual(chromePayloads().at(-1), { fullscreen: false, trafficLights: true })

  // 5) Skips sending when webContents or window is destroyed.
  const countBeforeGuards = chromePayloads().length
  h.setWindowDestroyed(true)
  h.window.emit('enter-full-screen')
  assert.equal(chromePayloads().length, countBeforeGuards)
  h.setWindowDestroyed(false)

  wc.destroyed = true
  h.window.emit('enter-full-screen')
  h.window.emit('enter-html-full-screen')
  assert.equal(chromePayloads().length, countBeforeGuards)
  wc.destroyed = false

  // 6) Destroying / closing the view removes all window and dom-ready listeners; reopening in fullscreen injects =1.
  h.views.close(record)
  assert.equal(h.window.listenerCount('enter-full-screen'), 0)
  assert.equal(h.window.listenerCount('leave-full-screen'), 0)
  assert.equal(h.window.listenerCount('enter-html-full-screen'), 0)
  assert.equal(h.window.listenerCount('leave-html-full-screen'), 0)
  h.setWindowFullScreen(true)
  h.window.emit('enter-full-screen')
  h.window.emit('leave-full-screen')
  h.window.emit('enter-html-full-screen')
  h.window.emit('leave-html-full-screen')
  assert.equal(chromePayloads().length, countBeforeGuards)

  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 1000, height: 700 } })
  const reopened = h.views.get('kode.new-ui', 'dsh')
  assert.equal(
    reopened.view.options.webPreferences.additionalArguments.includes('--kode-window-chrome-fullscreen=1'),
    true,
  )
})

test('non-macOS Views and extension-preload keep trafficLights=false and --kode-traffic-lights-inset=0px while syncing fullscreen attributes', async () => {
  const preloadSource = await readFile(new URL('../extension-preload.cjs', import.meta.url), 'utf8')
  const preloadFn = compileFunction(
    preloadSource,
    ['require', 'process', 'performance', 'document', 'MutationObserver', 'window', 'Event'],
  )

  function mountPreload(platform, { deferredRoot = false, argv = [] } = {}) {
    const attrs = new Map()
    const styles = new Map()
    const listeners = new Map()
    const dispatched = []
    let observerCallback = null
    const root = {
      setAttribute: (name, value) => attrs.set(name, String(value)),
      removeAttribute: name => attrs.delete(name),
      hasAttribute: name => attrs.has(name),
      toggleAttribute: (name, force) => {
        const shouldSet = force === undefined ? !attrs.has(name) : Boolean(force)
        if (shouldSet) attrs.set(name, '')
        else attrs.delete(name)
        return shouldSet
      },
      style: { setProperty: (name, value) => styles.set(name, String(value)) },
    }
    const doc = { documentElement: deferredRoot ? null : root }
    preloadFn(
      name => {
        assert.equal(name, 'electron')
        return {
          contextBridge: { exposeInMainWorld() {} },
          ipcRenderer: {
            invoke: async () => null,
            on: (channel, handler) => {
              const list = listeners.get(channel) ?? []
              list.push(handler)
              listeners.set(channel, list)
            },
            removeListener() {},
            send() {},
          },
          webUtils: { getPathForFile: () => '' },
        }
      },
      { argv, platform },
      { setResourceTimingBufferSize() {} },
      doc,
      class {
        constructor(cb) { observerCallback = cb }
        observe() {}
        disconnect() { observerCallback = null }
      },
      { dispatchEvent: event => dispatched.push(event.type) },
      class { constructor(type) { this.type = type } },
    )
    return {
      attrs,
      styles,
      dispatched,
      attachRoot() {
        doc.documentElement = root
        observerCallback?.()
      },
      emitIpc(channel, payload) {
        for (const handler of listeners.get(channel) ?? []) handler({}, payload)
      },
    }
  }

  // 1) macOS preload defaults + end-to-end sync with Views IPC payloads + dirty payload rejection.
  {
    const preload = mountPreload('darwin')
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'true')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '86px')
    assert.equal(preload.attrs.has('data-fullscreen'), false)
    assert.equal(preload.attrs.has('data-kode-fullscreen'), false)

    for (const invalid of [null, undefined, 'fullscreen', 1, [], {}, { fullscreen: 'true', trafficLights: false }, { fullscreen: true, trafficLights: 0 }]) {
      preload.emitIpc('kode:window-chrome', invalid)
    }
    assert.equal(preload.dispatched.length, 0, 'malformed payloads are ignored')
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'true')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '86px')

    preload.emitIpc('kode:window-chrome', { fullscreen: true, trafficLights: false })
    assert.equal(preload.attrs.get('data-fullscreen'), '')
    assert.equal(preload.attrs.get('data-kode-fullscreen'), '')
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'false')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '0px')
    assert.deepEqual(preload.dispatched, ['kode-window-chrome'])

    preload.emitIpc('kode:window-chrome', { fullscreen: false, trafficLights: true })
    assert.equal(preload.attrs.has('data-fullscreen'), false)
    assert.equal(preload.attrs.has('data-kode-fullscreen'), false)
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'true')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '86px')
    assert.deepEqual(preload.dispatched, ['kode-window-chrome', 'kode-window-chrome'])

    // Contradictory { fullscreen: true, trafficLights: true } on macOS is clamped to trafficLights=false / 0px.
    preload.emitIpc('kode:window-chrome', { fullscreen: true, trafficLights: true })
    assert.equal(preload.attrs.get('data-fullscreen'), '')
    assert.equal(preload.attrs.get('data-kode-fullscreen'), '')
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'false')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '0px')
  }

  // 1b) macOS preload created in an already-fullscreen Space (--kode-window-chrome-fullscreen=1) sets 0px on frame 0.
  {
    const fullscreenBoot = mountPreload('darwin', { argv: ['--kode-window-chrome-fullscreen=1'] })
    assert.equal(fullscreenBoot.attrs.get('data-fullscreen'), '')
    assert.equal(fullscreenBoot.attrs.get('data-kode-fullscreen'), '')
    assert.equal(fullscreenBoot.attrs.get('data-kode-traffic-lights'), 'false')
    assert.equal(fullscreenBoot.styles.get('--kode-traffic-lights-inset'), '0px')

    fullscreenBoot.emitIpc('kode:window-chrome', { fullscreen: false, trafficLights: true })
    assert.equal(fullscreenBoot.attrs.has('data-fullscreen'), false)
    assert.equal(fullscreenBoot.attrs.has('data-kode-fullscreen'), false)
    assert.equal(fullscreenBoot.attrs.get('data-kode-traffic-lights'), 'true')
    assert.equal(fullscreenBoot.styles.get('--kode-traffic-lights-inset'), '86px')
  }

  // 2) Early IPC before documentElement exists is preserved once MutationObserver runs mark().
  {
    const deferred = mountPreload('darwin', { deferredRoot: true })
    deferred.emitIpc('kode:window-chrome', { fullscreen: true, trafficLights: false })
    deferred.attachRoot()
    assert.equal(deferred.attrs.get('data-fullscreen'), '')
    assert.equal(deferred.attrs.get('data-kode-fullscreen'), '')
    assert.equal(deferred.attrs.get('data-kode-traffic-lights'), 'false')
    assert.equal(deferred.styles.get('--kode-traffic-lights-inset'), '0px')
  }

  // 3) Non-macOS (win32 and linux): trafficLights is always false and inset is always 0px.
  for (const platform of ['win32', 'linux']) {
    const h = createHarness({ platform })
    const preload = mountPreload(platform)
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'false', platform)
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '0px', platform)

    await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 1000, height: 700 } })
    const wc = h.createdViews[0].webContents
    const latestChrome = () => h.calls.filter(([name]) => name === 'kode:window-chrome').at(-1)?.[1]

    wc.emit('dom-ready')
    assert.deepEqual(latestChrome(), { fullscreen: false, trafficLights: false })
    preload.emitIpc('kode:window-chrome', latestChrome())
    assert.equal(preload.attrs.has('data-fullscreen'), false)
    assert.equal(preload.attrs.has('data-kode-fullscreen'), false)
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'false')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '0px')

    h.setWindowFullScreen(true)
    h.window.emit('enter-full-screen')
    assert.deepEqual(latestChrome(), { fullscreen: true, trafficLights: false })
    preload.emitIpc('kode:window-chrome', latestChrome())
    assert.equal(preload.attrs.get('data-fullscreen'), '')
    assert.equal(preload.attrs.get('data-kode-fullscreen'), '')
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'false')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '0px')

    h.setWindowFullScreen(false)
    h.window.emit('leave-full-screen')
    assert.deepEqual(latestChrome(), { fullscreen: false, trafficLights: false })
    preload.emitIpc('kode:window-chrome', latestChrome())
    assert.equal(preload.attrs.has('data-fullscreen'), false)
    assert.equal(preload.attrs.has('data-kode-fullscreen'), false)
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'false')
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '0px')

    h.window.emit('enter-html-full-screen')
    assert.deepEqual(latestChrome(), { fullscreen: true, trafficLights: false })
    h.window.emit('leave-html-full-screen')
    assert.deepEqual(latestChrome(), { fullscreen: false, trafficLights: false })

    // Defense-in-depth: even if a mis-sent IPC carries trafficLights=true on non-macOS, preload clamps it to false / 0px.
    preload.emitIpc('kode:window-chrome', { fullscreen: false, trafficLights: true })
    assert.equal(preload.attrs.get('data-kode-traffic-lights'), 'false', platform)
    assert.equal(preload.styles.get('--kode-traffic-lights-inset'), '0px', platform)

    h.views.destroy()
  }
})

test('Views and extension-preload report power source & thermal state without flagging data-kode-battery on normal battery power', async t => {
  let onBattery = false
  let thermalState = 'nominal'
  const h = createHarness()
  t.after(() => h.views.destroy())
  h.powerMonitor.isOnBatteryPower = () => onBattery
  h.powerMonitor.getCurrentThermalState = () => thermalState

  await h.views.show({ extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } })
  const record = h.views.get('kode.new-ui', 'dsh')
  const wc = record.view.webContents
  wc.emit('dom-ready')

  onBattery = true
  h.powerMonitor.emit('on-battery')
  thermalState = 'critical'
  h.powerMonitor.emit('thermal-state-change')
  onBattery = false
  thermalState = 'nominal'
  h.powerMonitor.emit('on-ac')

  const powerPayloads = h.calls.filter(([name]) => name === 'kode:power').map(([, payload]) => payload)
  assert.deepEqual(powerPayloads, [
    { onBattery: false, thermalState: 'nominal' },
    { onBattery: true, thermalState: 'nominal' },
    { onBattery: true, thermalState: 'critical' },
    { onBattery: false, thermalState: 'nominal' },
  ])

  // Closing the view unsubscribes all powerMonitor listeners.
  h.views.close(record)
  assert.equal(h.powerMonitor.listenerCount('on-battery'), 0)
  assert.equal(h.powerMonitor.listenerCount('on-ac'), 0)
  assert.equal(h.powerMonitor.listenerCount('thermal-state-change'), 0)
  assert.equal(h.powerMonitor.listenerCount('resume'), 0)

  // Evaluate extension-preload.cjs against early & live kode:power IPC events.
  const preloadSource = await readFile(new URL('../extension-preload.cjs', import.meta.url), 'utf8')
  const ipcHandlers = new Map()
  const attrs = new Map([['data-kode-battery', '']])
  const dispatched = []
  let observerCallback = null
  const mockDocument = { documentElement: null }
  const rootEl = {
    style: { setProperty() {} },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => attrs.get(k) ?? null,
    removeAttribute: k => attrs.delete(k),
    hasAttribute: k => attrs.has(k),
    toggleAttribute: (k, force) => {
      const next = force === undefined ? !attrs.has(k) : Boolean(force)
      if (next) attrs.set(k, '')
      else attrs.delete(k)
      return next
    },
  }
  const preloadFn = compileFunction(preloadSource, ['require', 'process', 'performance', 'document', 'MutationObserver', 'window', 'Event', 'Buffer'])
  preloadFn(
    () => ({
      contextBridge: { exposeInMainWorld() {} },
      ipcRenderer: {
        invoke: async () => {},
        on: (channel, fn) => ipcHandlers.set(channel, fn),
        removeListener() {},
        send() {},
      },
      webUtils: { getPathForFile: () => '' },
    }),
    { argv: [], platform: 'darwin' },
    { setResourceTimingBufferSize() {} },
    mockDocument,
    class { constructor(cb) { observerCallback = cb } observe() {} disconnect() {} },
    { dispatchEvent: event => dispatched.push(event.type) },
    class { constructor(type) { this.type = type } },
    Buffer,
  )

  // Power event before documentElement exists is queued and applied once documentElement mounts.
  ipcHandlers.get('kode:power')({}, { onBattery: true, thermalState: 'nominal' })
  assert.deepEqual(dispatched, ['kode-power'])
  mockDocument.documentElement = rootEl
  observerCallback()
  assert.equal(attrs.get('data-kode-power-source'), 'battery')
  assert.equal(attrs.get('data-kode-thermal-state'), 'nominal')
  assert.equal(attrs.has('data-kode-battery'), false, 'unplugging at normal battery never sets data-kode-battery')
  assert.equal(attrs.has('data-kode-low-power-mode'), false)

  // Switching back to AC updates data-kode-power-source to "ac".
  ipcHandlers.get('kode:power')({}, { onBattery: false, thermalState: 'unknown' })
  assert.equal(attrs.get('data-kode-power-source'), 'ac')
  assert.equal(attrs.has('data-kode-thermal-state'), false)
  assert.equal(attrs.has('data-kode-battery'), false)
  assert.equal(dispatched.length, 2)
})
