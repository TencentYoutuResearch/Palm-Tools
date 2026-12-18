import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { compileFunction } from 'node:vm'

const source = await readFile(new URL('../views.mjs', import.meta.url), 'utf8')
const dsh = { extension: 'kode.new-ui', view: 'dsh', rect: { x: 0, y: 0, width: 800, height: 600 } }

// Exercise the native view lifecycle with a manually completed navigation.
// Stub Electron and disk access so no user profile or running DSH is needed.
function fixture() {
  const started = Promise.withResolvers(), load = Promise.withResolvers()
  const attached = new Set(), reveals = []
  class WebContentsView {
    visible = true
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      loadURL: () => { started.resolve(this); return load.promise },
      executeJavaScript: async () => {},
      isDestroyed: () => !!this.closed,
      close: () => { this.closed = true },
    })
    setBounds(bounds) { this.bounds = bounds }
    setVisible(visible) {
      if (visible && attached.has(this)) reveals.push(this.bounds)
      this.visible = visible
    }
  }
  const contentView = {
    addChildView(view) {
      if (!attached.has(view) && view.visible) reveals.push(view.bounds)
      attached.add(view)
    },
    removeChildView(view) { attached.delete(view) },
  }
  const mocks = {
    powerMonitor: Object.assign(new EventEmitter(), { isOnBatteryPower: () => false }),
    WebContentsView, app: { getPath: () => '.', getVersion: () => 'test' },
    session: { fromPartition: () => ({}) }, join, homedir: () => '.', readFile: async () => '{}',
    configureExtensionProxy: async () => {}, prepareExtensionAssets: async () => false,
    createViewDiagnostics: () => () => {}, rendererError: () => ({}),
  }
  const body = source.replace(/^import .*$/gm, '').replace(/^export /gm, '')
  const Views = compileFunction(body + '\nreturn Views', Object.keys(mocks))(...Object.values(mocks))
  const engine = { invoke: async command => command === 'extension_list'
    ? [{ id: dsh.extension, dir: '.' }] : { url: 'http://127.0.0.1:8800/', contribution: {} } }
  const overlays = { refresh() {}, restack() {}, hideOwner() {}, closeOwner() {} }
  const coverage = []
  const webContents = {
    isDestroyed: () => false,
    setBackgroundThrottling: value => assert.equal(value, true),
    send(channel, covered) {
      assert.equal(channel, 'kode:coverage')
      coverage.push(covered)
    },
  }
  const views = new Views({ contentView, webContents }, engine, { shell: '.', embed: 'embed.js' }, overlays, overlays)
  return { views, coverage, started: started.promise, load, reveals, attached }
}

test('DSH keeps startup progress uncovered until the latest show can reveal the loaded page', async () => {
  const { views, started, load, reveals, attached } = fixture()
  const first = views.show(dsh)
  const native = await started
  assert.deepEqual(reveals, [])
  assert.equal(views.get(dsh.extension, dsh.view).visible, false)
  assert.deepEqual(native.bounds, dsh.rect)
  const rect = { ...dsh.rect, width: 920 }
  const latest = views.show({ ...dsh, restack: true, rect })
  assert.equal(native.visible, false)
  load.resolve()
  await Promise.all([first, latest])
  assert.deepEqual([...attached], [native])
  assert.deepEqual(reveals, [rect])
  assert.equal(views.get(dsh.extension, dsh.view).visible, true)
})

test('hiding DSH during load cancels its reveal and a later show reuses it', async () => {
  const { views, coverage, started, load, reveals } = fixture()
  const opening = views.show(dsh)
  const native = await started
  views.hide(dsh.extension)
  load.resolve()
  await opening
  assert.deepEqual(reveals, [])
  await views.show(dsh)
  assert.equal(views.get(dsh.extension, dsh.view).view, native)
  assert.deepEqual(reveals, [dsh.rect])
  assert.deepEqual(coverage, [true])
  views.hide(dsh.extension)
  assert.deepEqual(coverage, [true, false])
})

test('failed DSH navigation removes the hidden native view and propagates the error', async () => {
  const { views, started, load, reveals, attached } = fixture()
  const opening = views.show(dsh)
  const native = await started
  load.reject(new Error('load failed'))
  await assert.rejects(opening, /load failed/)
  assert.deepEqual(reveals, [])
  assert.equal(native.closed, true)
  assert.equal(attached.size, 0)
  assert.equal(views.pending.size, 0)
  assert.equal(views.get(dsh.extension, dsh.view), undefined)
})
