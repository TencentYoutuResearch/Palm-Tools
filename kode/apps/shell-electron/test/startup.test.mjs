import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { guardSubframeNavigation } from '../web-policy.mjs'
import { windowsTitleBarOverlayForTheme } from '../titlebar-overlay.mjs'
import { compileFunction } from 'node:vm'

// Exercise the actual startup functions without importing Electron or opening
// an OS window. Keep both handshakes manually controlled (no timing guesses).
const source = await readFile(new URL('../main.mjs', import.meta.url), 'utf8')
const startup = source.slice(source.indexOf('function send('), source.indexOf('async function smoke('))

function fixture({ dark = false, platform = 'darwin' } = {}) {
  const handshake = Promise.withResolvers()
  const rendered = Promise.withResolvers()
  const events = []
  const sent = []
  const handlers = new Map()
  const windowOptions = []
  let owner = { extension: 'kode.new-ui', name: 'dsh' }
  const contents = {
    mainFrame: { url: 'kode-app://gui/' },
    on() {}, setWindowOpenHandler() {},
    async insertCSS() { events.push('css') },
    send(channel, event, payload) { sent.push([channel, event, payload]) },
  }
  const mocks = {
    guardSubframeNavigation,
    windowsTitleBarOverlayForTheme,
    app: { getPath: () => '.', getVersion: () => 'test' },
    nativeTheme: { shouldUseDarkColors: dark },
    paths: { shell: '.' }, root: '.', join, existsSync: () => false,
    walkthrough: false,
    process: { env: {}, platform, resourcesPath: '.' },
    protocol: { handle() {} }, daemonEnvironment: () => ({}),
    createBotNotifications() {}, autoUpdater: {}, createUpdater() {},
    nativeCommands: () => ({}), Desktop: class {}, SidebarBrowser: class {}, Views: class { owner() { return owner } },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), on() {} },
    EngineClient: class {
      start() { events.push('start'); return handshake.promise }
      invoke(command) { events.push(command); return command }
    },
    BrowserWindow: class {
      constructor(options) { windowOptions.push(options) }
      webContents = contents
      on() {}
      isDestroyed() { return false }
      loadURL() { events.push('load'); return rendered.promise }
      show() { events.push('show') }
    },
  }
  const { start, mainWindowOptions } = compileFunction(
    `let engine, window, views, quitting = false;\n${startup}\nreturn { start, mainWindowOptions }`,
    Object.keys(mocks),
  )(...Object.values(mocks))
  const ready = start()
  const invoke = () => handlers.get('kode:invoke')({ sender: contents, senderFrame: contents.mainFrame }, 'list_backends')
  const viewRequest = (action, params = {}) => handlers.get('kode:view-request')({ sender: contents, senderFrame: contents.mainFrame }, action, params)
  return { events, ready, handshake, rendered, invoke, viewRequest, sent, windowOptions, mainWindowOptions,
    nativeTheme: mocks.nativeTheme, setOwner: value => { owner = value } }
}

test('GUI loads concurrently but early RPC and display wait for the engine', async () => {
  const { events, ready, handshake, rendered, invoke } = fixture()
  assert.deepEqual(events, ['start', 'load'])
  const response = invoke()
  rendered.resolve()
  await Promise.resolve()
  assert.deepEqual(events, ['start', 'load', 'css'])
  handshake.resolve()
  assert.equal(await response, 'list_backends')
  await ready
  assert.deepEqual(events.slice(-2), ['list_backends', 'show'])
})

test('failed engine handshake fails startup and queued RPC without showing a window', async () => {
  const { events, ready, handshake, rendered, invoke } = fixture()
  const response = invoke()
  handshake.reject(new Error('boot failed'))
  await Promise.all([assert.rejects(ready, /boot failed/), assert.rejects(response, /boot failed/)])
  rendered.resolve()
  await Promise.resolve()
  assert.ok(!events.includes('show') && !events.includes('list_backends'))
})

test('DSH update actions are whitelisted for the DSH view only', async () => {
  const { ready, handshake, rendered, viewRequest, sent, setOwner } = fixture()
  const actions = ['app-update-state', 'app-update-check', 'app-update-install', 'app-update-restart']
  for (const action of actions) await viewRequest(action)
  assert.deepEqual(sent, actions.map(action => ['kode:event', 'extension-view-action',
    { extension: 'kode.new-ui', view: 'dsh', action, params: {} }]))

  setOwner({ extension: 'kode.new-ui', name: 'panel' })
  for (const action of actions) await assert.rejects(viewRequest(action), /DSH view required/)
  setOwner({ extension: 'kode.other', name: 'dsh' })
  await assert.rejects(viewRequest('app-update-install'), /DSH view required/)
  assert.equal(sent.length, actions.length, 'rejected update actions must not reach the GUI')

  // Ordinary view actions are still available to other extensions.
  await viewRequest('panels')
  assert.deepEqual(sent.at(-1), ['kode:event', 'extension-view-action',
    { extension: 'kode.other', view: 'dsh', action: 'panels', params: {} }])
  handshake.resolve()
  rendered.resolve()
  await ready
})

test('BrowserWindow background follows the native theme at startup', async () => {
  for (const [dark, expected] of [[false, '#FFFFFF'], [true, '#151517']]) {
    const { windowOptions, ready, handshake, rendered } = fixture({ dark })
    assert.equal(windowOptions[0].backgroundColor, expected)
    handshake.resolve()
    rendered.resolve()
    await ready
  }
})

test('BrowserWindow sets trafficLightPosition { x: 20, y: 20 } only on macOS', async () => {
  const macos = fixture({ platform: 'darwin' })
  assert.equal(macos.windowOptions[0].titleBarStyle, 'hiddenInset')
  assert.deepEqual(macos.windowOptions[0].trafficLightPosition, { x: 20, y: 20 })
  assert.equal(Object.hasOwn(macos.windowOptions[0], 'titleBarOverlay'), false)
  macos.handshake.resolve()
  macos.rendered.resolve()
  await macos.ready

  const linux = fixture({ platform: 'linux' })
  assert.equal(linux.windowOptions[0].titleBarStyle, 'hidden')
  assert.equal(Object.hasOwn(linux.windowOptions[0], 'trafficLightPosition'), false)
  assert.equal(Object.hasOwn(linux.windowOptions[0], 'titleBarOverlay'), false)
  assert.equal(Object.hasOwn(linux.mainWindowOptions({ platform: 'win32' }), 'trafficLightPosition'), false)
  linux.handshake.resolve()
  linux.rendered.resolve()
  await linux.ready
})
