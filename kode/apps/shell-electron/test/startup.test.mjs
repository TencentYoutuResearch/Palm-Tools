import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { compileFunction } from 'node:vm'

// Exercise the actual startup functions without importing Electron or opening
// an OS window. Keep both handshakes manually controlled (no timing guesses).
const source = await readFile(new URL('../main.mjs', import.meta.url), 'utf8')
const startup = source.slice(source.indexOf('function send('), source.indexOf('async function smoke('))

function fixture() {
  const handshake = Promise.withResolvers()
  const rendered = Promise.withResolvers()
  const events = []
  const handlers = new Map()
  const contents = {
    mainFrame: { url: 'kode-app://gui/' },
    on() {}, setWindowOpenHandler() {},
    async insertCSS() { events.push('css') },
  }
  const mocks = {
    app: { getPath: () => '.', getVersion: () => 'test' },
    paths: { shell: '.' }, root: '.', join, existsSync: () => false,
    walkthrough: false,
    process: { env: {}, platform: 'darwin', resourcesPath: '.' },
    protocol: { handle() {} }, daemonEnvironment: () => ({}),
    createBotNotifications() {}, autoUpdater: {}, createUpdater() {},
    nativeCommands: () => ({}), Desktop: class {}, SidebarBrowser: class {}, Views: class {},
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), on() {} },
    EngineClient: class {
      start() { events.push('start'); return handshake.promise }
      invoke(command) { events.push(command); return command }
    },
    BrowserWindow: class {
      webContents = contents
      on() {}
      isDestroyed() { return false }
      loadURL() { events.push('load'); return rendered.promise }
      show() { events.push('show') }
    },
  }
  const start = compileFunction(`let engine, window, views, quitting = false;\n${startup}\nreturn start`, Object.keys(mocks))(...Object.values(mocks))
  const ready = start()
  const invoke = () => handlers.get('kode:invoke')({ sender: contents, senderFrame: contents.mainFrame }, 'list_backends')
  return { events, ready, handshake, rendered, invoke }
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
