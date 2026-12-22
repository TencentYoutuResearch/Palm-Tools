import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { installDesktopShell, screenCutouts } from '../src/desktop-shell.js'

async function fixture(rows = [{ id: 1, left: 663.5, right: 848.5, height: 33 }, { id: 2 }]) {
  const handlers = new Map(), listeners = new Map(), notes = []
  const app = new EventEmitter(), screen = new EventEmitter()
  app.whenReady = async () => {}
  screen.getDisplayMatching = bounds => bounds.x > 1500
    ? { id: 2, bounds: { x: 1600, y: 0, width: 1920, height: 1080 }, workArea: { x: 1600, y: 25, width: 1920, height: 1055 } }
    : { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 33, width: 1512, height: 949 } }
  const parent = new EventEmitter(), child = new EventEmitter()
  const frame = {}, sender = { mainFrame: frame, getURL: () => 'dsh-app://app/', send: (...args) => { sender.sent = args } }
  const contents = Object.assign(new EventEmitter(), {
    url: 'about:blank', loading: false, dataset: {}, styles: new Map(), executions: 0,
    setWindowOpenHandler() {}, getURL() { return this.url }, isLoadingMainFrame() { return this.loading },
    async executeJavaScript(source) {
      this.executions++
      const root = { dataset: this.dataset, style: { setProperty: (key, value) => this.styles.set(key, value) } }
      return runInNewContext(source, { document: { documentElement: root } })
    },
  })
  Object.assign(parent, { id: 1, webContents: sender, isVisible: () => true, isMinimized: () => false, isDestroyed: () => false, getBounds: () => ({ x: 0, y: 50, width: 900, height: 600 }), restore() { this.restored = true }, show() { this.shown = true }, focus() { this.focused = true } })
  Object.assign(child, { webContents: contents, isDestroyed: () => false, isVisible() { return !!this.visible }, setBounds(bounds) { this.bounds = bounds }, getBounds() { return this.bounds }, setAlwaysOnTop(flag, level) { this.level = level }, setVisibleOnAllWorkspaces(flag, options) { this.workspaces = { flag, options } }, showInactive() { this.visible = true }, hide() { this.visible = false }, close() { this.emit('closed') } })
  let focused = parent
  class Notification extends EventEmitter { constructor(data) { super(); this.data = data; notes.push(this) } show() { this.emit('show') } close() { this.emit('close') } }
  const bridge = installDesktopShell({ app, screen, BrowserWindow: { fromWebContents: s => s === sender ? parent : null, getFocusedWindow: () => focused }, ipcMain: { handle: (key, fn) => handlers.set(key, fn), on: (key, fn) => listeners.set(key, fn) }, Notification, shell: { openExternal: async () => {} } }, () => rows)
  await app.whenReady()
  return { bridge, parent, child, contents, app, notes, handlers, listeners, event: { sender, senderFrame: frame }, focus: window => { focused = window; app.emit('browser-window-focus') } }
}
test('one native panel follows the owning display, avoids the camera and stays on the owning display when DSH loses focus', async () => {
  const f = await fixture()
  if (process.platform === 'darwin') {
    const result = f.bridge.windowOpen(f.parent, { frameName: 'kode-token-island', url: 'about:blank' })
    assert.equal(result.overrideBrowserWindowOptions.type, 'panel')
    assert.equal(result.overrideBrowserWindowOptions.width, 96)
    assert.equal(result.overrideBrowserWindowOptions.roundedCorners, false)
    assert.equal(result.overrideBrowserWindowOptions.webPreferences.nodeIntegration, false)
  }
  assert.equal(f.bridge.windowOpen(f.parent, { frameName: 'kode-token-island', url: 'https://example.com' }), null)
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  assert.deepEqual(f.child.bounds, { x: 548, y: 0, width: 417, height: 33 })
  assert.equal(f.child.visible, true)
  assert.equal(f.child.level, 'pop-up-menu')
  f.child.hide()
  f.parent.emit('enter-full-screen')
  assert.equal(f.child.visible, true)
  assert.equal(f.child.workspaces.options.visibleOnFullScreen, true)
  f.parent.emit('leave-full-screen')
  assert.equal(f.child.visible, true)
  f.parent.getBounds = () => ({ x: 1700, y: 100, width: 900, height: 600 })
  f.parent.emit('move')
  assert.equal(f.child.bounds.x, 2512)
  assert.equal(f.child.bounds.height, 25)
  assert.equal(f.contents.dataset.kodeMenuCamera, 'false')
  assert.equal(f.contents.styles.get('--kode-camera-gap'), '0px')
  f.focus(null); assert.equal(f.child.visible, true)
  assert.equal(f.child.bounds.x, 2512, 'another app focus must not move the panel')
  f.focus(f.parent); assert.equal(f.child.visible, true)
  f.parent.isVisible = () => false; f.focus(f.child); assert.equal(f.child.visible, false)
  f.parent.isVisible = () => true; f.focus(f.parent)
  const resize = f.listeners.get('kode-desktop:island-size')
  resize({ ...f.event, senderFrame: {} }, { width: 640, height: 820 })
  assert.equal(f.child.bounds.width, 96)
  resize(f.event, { width: 640, height: 820 })
  assert.equal(f.child.bounds.width, 640)
  f.parent.emit('closed')
  assert.equal(f.parent.listenerCount('move'), 0)
  assert.equal(f.parent.listenerCount('enter-full-screen'), 0)
  assert.equal(f.parent.listenerCount('leave-full-screen'), 0)
})
test('a 33px menu bar without a cutout keeps the internal panel compact and centered', async () => {
  const f = await fixture([{ id: 1 }])
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  const resize = f.listeners.get('kode-desktop:island-size')
  for (const [requested, width] of [[160, 160], [40, 96]]) {
    resize(f.event, { width: requested, height: 28, wing: 182 })
    assert.deepEqual(f.child.bounds, { x: 756 - width / 2, y: 0, width, height: 28 })
    assert.equal(f.contents.dataset.kodeMenuCamera, 'false')
    assert.equal(f.contents.styles.get('--kode-camera-gap'), '0px')
    assert.equal(f.contents.styles.get('--kode-camera-center'), `${width / 2}px`)
  }
})

test('native notification bridge rejects foreign frames, reports delivery and sends click to its owner', async () => {
  const f = await fixture(), notify = f.handlers.get('kode-desktop:notification')
  await assert.rejects(notify({ ...f.event, senderFrame: {} }, { key: 'turn1', title: 'Complete', body: 'Task' }))
  assert.equal(f.notes.length, 0)
  assert.deepEqual(await notify(f.event, { key: 'turn1', title: 'Complete', body: 'Task' }), { status: 'shown' })
  f.parent.isMinimized = () => true
  f.notes[0].emit('click')
  assert.equal(f.parent.restored, true)
  assert.equal(f.parent.shown, true)
  assert.equal(f.parent.focused, true)
  assert.deepEqual(f.event.sender.sent, ['kode-desktop:notification-click', 'turn1'])
  await notify(f.event, { key: 'turn1', close: true })
})

test('desktop notifications format metadata and close by stable id or group', async () => {
  const f = await fixture(), notify = f.handlers.get('kode-desktop:notification')
  const emoji = '👩🏽‍💻'
  const payload = {
    id: 'stable', key: 'turn', group: 'thread', silent: true,
    title: emoji.repeat(81) + ' · Kode', subtitle: 'Kit', body: '【Envelope】 ' + emoji.repeat(221),
    avatar: 'gallery/kit', bot_name: 'Kit', bot_agent_type: 'codex', severity: 'warning',
  }
  await notify(f.event, payload)
  const mac = process.platform === 'darwin'
  assert.deepEqual(f.notes[0].data, {
    id: 'stable', title: emoji.repeat(79) + '…', ...(mac ? { subtitle: 'Kit' } : {}),
    body: (mac ? '' : 'Kit\n') + emoji.repeat(mac ? 219 : 215) + '…',
    threadIdentifier: 'thread', silent: true,
    avatar: 'gallery/kit', bot_name: 'Kit', bot_agent_type: 'codex', severity: 'warning',
  })
  await notify(f.event, { ...payload, body: 'Replacement' })
  f.notes[0].emit('click')
  await notify(f.event, { id: 'stable', close: true })
  f.notes[1].emit('click')
  await notify(f.event, payload)
  await notify(f.event, { threadIdentifier: 'thread', close: true })
  f.notes[2].emit('click')
  assert.equal(f.event.sender.sent, undefined)
})


test('full-screen menu hiding preserves the measured camera gap and disconnected displays are removed', () => {
  const cutout = { id: 1, left: 663, right: 848, height: 32 }
  let layouts = screenCutouts([cutout, { id: 2 }])
  layouts = screenCutouts([{ id: 1 }, { id: 2 }], layouts)
  assert.deepEqual(layouts.get(1), cutout)
  assert.equal(layouts.has(2), false)
  const changed = { ...cutout, left: 600, right: 800 }
  assert.deepEqual(screenCutouts([changed], layouts).get(1), changed)
  assert.equal(screenCutouts([{ id: 2 }], layouts).has(1), false)
})


test('app switching leaves the owner panel stable while minimize and hide still dismiss it', async () => {
  const f = await fixture()
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  let shows = 0
  const show = f.child.showInactive.bind(f.child)
  f.child.showInactive = () => { shows++; show() }
  const before = { ...f.child.bounds }
  f.app.emit('browser-window-blur', {}, f.parent)
  f.app.emit('did-resign-active'); f.focus(null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.child.visible, true)
  assert.deepEqual(f.child.bounds, before); assert.equal(shows, 0)
  f.app.emit('did-become-active'); assert.equal(shows, 0)
  f.parent.isMinimized = () => true; f.parent.emit('minimize')
  assert.equal(f.child.visible, false)
  f.parent.isMinimized = () => false; f.parent.emit('restore')
  assert.equal(f.child.visible, true)
  f.parent.isVisible = () => false; f.parent.emit('hide'); assert.equal(f.child.visible, false)
  f.parent.isVisible = () => true; f.parent.emit('show'); assert.equal(f.child.visible, true)
  f.parent.getBounds = () => ({ x: 1700, y: 100, width: 900, height: 600 })
  f.parent.emit('resize'); assert.equal(f.child.bounds.x, 2512)
  f.parent.getBounds = () => ({ x: 0, y: 50, width: 900, height: 600 })
  f.parent.emit('moved'); assert.equal(f.child.bounds.x, 548)
  const resize = f.listeners.get('kode-desktop:island-size')
  resize(f.event, { width: 164, wing: 73, height: 28 })
  assert.deepEqual(f.child.bounds, { x: 591, y: 0, width: 331, height: 33 }, 'compact camera wings shrink symmetrically below 116px')
  resize(f.event, { width: 96, wing: 24, height: 28 })
  assert.deepEqual(f.child.bounds, { x: 616, y: 0, width: 281, height: 33 }, 'camera wings clamp to the 48px safety floor')
  resize(f.event, { width: 308, wing: 182, height: 28 })
  assert.deepEqual(f.child.bounds, { x: 482, y: 0, width: 549, height: 33 }, 'symmetrical camera wings widen equally around screen center')
  f.child.close()
  for (const event of ['move', 'moved', 'resize']) assert.equal(f.parent.listenerCount(event), 0)
})


test('Space transitions cannot turn native panel drift into a new expansion size', async () => {
  const f = await fixture()
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  const collapsed = { ...f.child.bounds }
  // Model synchronous native notifications from setBounds too: correcting drift
  // must not recursively reposition the same panel.
  f.child.setBounds = function(bounds) { this.bounds = bounds; this.emit('move'); this.emit('resize') }
  f.child.bounds = { x: 400, y: 450, width: 500, height: 300 }
  f.child.emit('move')
  assert.deepEqual(f.child.bounds, collapsed)
  const resize = f.listeners.get('kode-desktop:island-size')
  resize(f.event, { width: 640, height: 820 })
  const expanded = { ...f.child.bounds }
  f.child.bounds = { x: 400, y: 200, width: 300, height: 28 }
  f.child.emit('resize')
  assert.deepEqual(f.child.bounds, expanded, 'native resize cannot collapse an expanded panel')
  resize(f.event, { width: 96, height: 28 })
  f.child.hide()
  f.child.showInactive = function() { this.visible = true; this.bounds = { x: 400, y: 450, width: 500, height: 300 }; this.emit('show') }
  f.app.emit('did-become-active')
  assert.deepEqual(f.child.bounds, collapsed, 'showing a panel reasserts the menu-bar position')
  f.child.close()
  for (const event of ['move', 'moved', 'resize', 'show']) assert.equal(f.child.listenerCount(event), 0)
})

test('the committed popup receives the camera layout on every completed load', async () => {
  const f = await fixture(), c = f.contents
  c.url = ''
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  assert.equal(c.executions, 0, 'an idle pre-commit frame has no document to cache')

  c.url = 'about:blank'
  c.loading = true
  f.parent.emit('move')
  assert.equal(c.executions, 0)
  c.emit('did-finish-load')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(c.dataset, { kodeMenuCamera: 'true' })
  assert.deepEqual(Object.fromEntries(c.styles), {
    '--kode-camera-gap': '185px', '--kode-camera-center': '208px', '--kode-wing-width': '116px', '--kode-menu-height': '33px',
  })
  c.loading = false
  f.parent.emit('move')
  assert.equal(c.executions, 1)

  c.dataset = {}; c.styles.clear()
  c.emit('did-finish-load')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(c.executions, 2)
  assert.equal(c.dataset.kodeMenuCamera, 'true')
  assert.equal(c.styles.get('--kode-menu-height'), '33px')
})

test('rejected or unapplied camera injections are retried on the next refresh', async () => {
  const f = await fixture(), c = f.contents
  const execute = c.executeJavaScript.bind(c)
  let attempts = 0
  c.executeJavaScript = source => {
    attempts++
    if (attempts === 1) return Promise.reject(new Error('frame replaced'))
    if (attempts === 2) return Promise.resolve(false)
    return execute(source)
  }
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  assert.equal(attempts, 1, 'refreshes coalesce during injection')
  for (let attempt = 2; attempt <= 3; attempt++) {
    await new Promise(resolve => setImmediate(resolve))
    f.parent.emit('move')
    assert.equal(attempts, attempt)
  }
  await new Promise(resolve => setImmediate(resolve))
  f.parent.emit('move')
  assert.equal(attempts, 3)
  assert.equal(c.dataset.kodeMenuCamera, 'true')
})

test('a late acknowledgement from the prior popup document cannot cache its layout', async () => {
  const f = await fixture(), c = f.contents
  const execute = c.executeJavaScript.bind(c)
  let finishOldInjection, attempts = 0
  c.executeJavaScript = source => {
    attempts++
    if (attempts === 1) return new Promise(resolve => { finishOldInjection = resolve })
    if (attempts === 2) return Promise.reject(new Error('new document not ready'))
    return execute(source)
  }
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  c.loading = true
  c.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  c.loading = false
  c.emit('did-finish-load')
  await new Promise(resolve => setImmediate(resolve))
  finishOldInjection(true)
  await new Promise(resolve => setImmediate(resolve))

  f.parent.emit('move')
  assert.equal(attempts, 3)
  assert.equal(c.dataset.kodeMenuCamera, 'true')
})

test('a collapsed HUD temporarily extends the window below the menu without changing its layout', async () => {
  const f = await fixture(), c = f.contents
  f.bridge.childCreated(f.parent, f.child, { frameName: 'kode-token-island' })
  await new Promise(resolve => setImmediate(resolve))
  const collapsed = { ...f.child.bounds }
  const resize = f.listeners.get('kode-desktop:island-size')
  resize(f.event, { width: 96, height: 28, hudHeight: 33 })
  assert.deepEqual(f.child.bounds, collapsed)
  resize(f.event, { width: 96, height: 28, hudHeight: 102.25 })
  assert.deepEqual(f.child.bounds, { ...collapsed, height: 103 })
  assert.equal(c.executions, 1)
  assert.equal(c.styles.get('--kode-menu-height'), '33px')

  resize(f.event, { width: 96, height: 28 })
  assert.deepEqual(f.child.bounds, collapsed)
  resize(f.event, { width: 640, height: 420, hudHeight: 700 })
  assert.equal(f.child.bounds.height, 420)
  resize(f.event, { width: 96, height: 28, hudHeight: 0 })
  assert.deepEqual(f.child.bounds, collapsed)
})
